import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Prisma, Session } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { AppError, ErrorCode } from '../../common/errors/app-error.js';
import { audit } from '../audit/audit.js';
import { notify, readPrefs } from '../notifications/notify.js';
import { sendMailInBackground } from '../mail/mailer.js';
import { newSignupEmail, signupReceivedEmail } from '../mail/templates.js';
import { PERMISSIONS, SYSTEM_ROLES } from '../rbac/permissions.js';
import { accessOf, roleInclude, type UserWithRole } from '../rbac/rbac.js';
import { auth, requireAuth } from './auth.middleware.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password.js';
import { adminSessionActive, createSession, destroySession, resolveSession } from './session.js';

export const authRouter = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, _res, next) => next(new AppError(429, ErrorCode.RATE_LIMITED, 'Too many attempts, try again in a few minutes')),
});

const email = z.string().trim().toLowerCase().email().max(255);
const password = z.string().min(8, 'Password must be at least 8 characters').max(200);

/** Nepal mobile/landline or international: digits, spaces, dashes, an optional leading +. */
const phone = z
  .string()
  .trim()
  .min(7, 'Enter a valid phone number')
  .max(30)
  .regex(/^\+?[0-9][0-9 -]{5,28}$/, 'Enter a valid phone number');
const registerSchema = z.object({ name: z.string().trim().min(1).max(120), email, phone, password });
const loginSchema = z.object({ email, password: z.string().min(1).max(200) });
const profileSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  language: z.enum(['en', 'ne']).optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  notificationPrefs: z
    .object({ paymentDue: z.boolean(), depositUpdates: z.boolean(), trades: z.boolean(), exits: z.boolean() })
    .partial()
    .optional(),
});
const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: password });

/**
 * Emails listed in PLATFORM_ADMIN_EMAILS are approved and given the admin role
 * when they register or log in, so a fresh install always has a way in.
 */
async function applyBootstrapRole(user: UserWithRole): Promise<UserWithRole> {
  if (!env.PLATFORM_ADMIN_EMAILS.includes(user.email)) return user;
  if (user.platformRole === 'PLATFORM_ADMIN' && user.role?.key === SYSTEM_ROLES.ADMIN && user.status === 'ACTIVE') return user;
  const adminRole = await prisma.role.findUnique({ where: { key: SYSTEM_ROLES.ADMIN } });
  return prisma.user.update({
    where: { id: user.id },
    data: { platformRole: 'PLATFORM_ADMIN', ...(adminRole ? { roleId: adminRole.id } : {}), ...(user.status === 'PENDING' ? { status: 'ACTIVE', approvedAt: new Date() } : {}) },
    include: roleInclude,
  });
}

export async function currentUserDto(user: UserWithRole, session: Session) {
  const access = accessOf(user);
  const memberships = await prisma.membership.findMany({
    where: { userId: user.id, status: 'ACTIVE' },
    include: { portfolio: { select: { id: true, name: true, type: true, status: true } } },
    orderBy: { joinedAt: 'asc' },
  });
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    status: user.status,
    platformRole: user.platformRole,
    role: access.role,
    permissions: [...access.permissions].sort(),
    isPlatformAdmin: user.platformRole === 'PLATFORM_ADMIN',
    adminSessionActive: user.platformRole === 'PLATFORM_ADMIN' && adminSessionActive(session),
    adminUntil: session.adminUntil?.toISOString() ?? null,
    language: user.language,
    theme: user.theme,
    notificationPrefs: readPrefs(user.notificationPrefs),
    memberships: memberships.map((m) => ({
      membershipId: m.id,
      portfolioId: m.portfolio.id,
      portfolioName: m.portfolio.name,
      portfolioType: m.portfolio.type,
      portfolioStatus: m.portfolio.status,
      role: m.role,
    })),
  };
}

async function respondWithMe(req: Request, res: import('express').Response, status = 200) {
  const ctx = await resolveSession(req);
  if (!ctx) throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Please log in');
  res.status(status).json({ data: await currentUserDto(ctx.user, ctx.session) });
}

/**
 * Sign-up. The account starts PENDING: no session is created and the person
 * can't log in until someone with users.approve approves it and assigns a role.
 * The response says which happened so the site can show the right screen.
 */
authRouter.post('/register', authLimiter, async (req, res) => {
  const body = registerSchema.parse(req.body);
  if (await prisma.user.findUnique({ where: { email: body.email } })) {
    throw new AppError(409, ErrorCode.EMAIL_TAKEN, 'An account with this email already exists');
  }
  let user = await prisma.user.create({
    data: { name: body.name, email: body.email, phone: body.phone, status: 'PENDING', passwordHash: await hashPassword(body.password) },
    include: roleInclude,
  });
  user = await applyBootstrapRole(user);
  await audit(req, { action: 'user.register', entityType: 'user', entityId: user.id, summary: `${user.name} (${user.email}) signed up` });

  if (user.status === 'ACTIVE') {
    const session = await createSession(req, res, user.id);
    res.status(201).json({ data: { pending: false, user: await currentUserDto(user, session) } });
    return;
  }
  // Tell everyone who can approve sign-ups.
  const approvers = await prisma.user.findMany({
    where: { status: 'ACTIVE', role: { OR: [{ key: SYSTEM_ROLES.ADMIN }, { permissions: { some: { permission: { key: PERMISSIONS.USERS_APPROVE } } } }] } },
    select: { id: true, email: true },
  });
  sendMailInBackground(signupReceivedEmail({ to: user.email, name: user.name }));
  sendMailInBackground(newSignupEmail({ to: approvers.map((a) => a.email), name: user.name, email: user.email, phone: user.phone }));
  await notify(
    approvers.map((a) => a.id),
    { type: 'GENERAL', title: 'New sign-up waiting for approval', body: `${user.name} (${user.email}) registered and needs a role. Review it in the admin portal under Users.` },
  ).catch((err: unknown) => req.log.warn({ err }, 'could not notify approvers'));
  res.status(201).json({ data: { pending: true, user: { id: user.id, name: user.name, email: user.email, phone: user.phone, status: user.status } } });
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const body = loginSchema.parse(req.body);
  const found = await prisma.user.findUnique({ where: { email: body.email }, include: roleInclude });
  const ok = await verifyPassword(body.password, found?.passwordHash ?? DUMMY_HASH);
  if (!found || !ok) throw new AppError(401, ErrorCode.INVALID_CREDENTIALS, 'Email or password is incorrect');
  const checked = await applyBootstrapRole(found);
  if (checked.status === 'PENDING') throw new AppError(403, ErrorCode.ACCOUNT_PENDING, 'Your account is waiting for an admin to approve it');
  if (checked.status === 'REJECTED') {
    throw new AppError(403, ErrorCode.ACCOUNT_REJECTED, `Your sign-up was not approved${checked.rejectionReason ? `: ${checked.rejectionReason}` : ''}`);
  }
  if (checked.status !== 'ACTIVE') throw new AppError(403, ErrorCode.ACCOUNT_SUSPENDED, 'This account is suspended');
  const user = await prisma.user.update({ where: { id: checked.id }, data: { lastLoginAt: new Date() }, include: roleInclude });
  const session = await createSession(req, res, user.id);
  res.json({ data: await currentUserDto(user, session) });
});

authRouter.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.status(204).end();
});

/** Like GET /me, but answers `null` instead of 401 when signed out, so public pages can ask without an error. */
authRouter.get('/session', async (req, res) => {
  const ctx = await resolveSession(req);
  res.json({ data: ctx ? await currentUserDto(ctx.user, ctx.session) : null });
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const { user, session } = auth(req);
  res.json({ data: await currentUserDto(user, session) });
});

authRouter.patch('/me', requireAuth, async (req, res) => {
  const { user } = auth(req);
  const body = profileSchema.parse(req.body);
  const data: Prisma.UserUpdateInput = {};
  if (body.name !== undefined) data.name = body.name;
  if (body.phone !== undefined) data.phone = body.phone || null;
  if (body.language) data.language = body.language;
  if (body.theme) data.theme = body.theme;
  if (body.notificationPrefs) data.notificationPrefs = { ...readPrefs(user.notificationPrefs), ...body.notificationPrefs };
  await prisma.user.update({ where: { id: user.id }, data });
  await respondWithMe(req, res);
});

authRouter.post('/me/password', requireAuth, authLimiter, async (req, res) => {
  const { user, session } = auth(req);
  const body = passwordChangeSchema.parse(req.body);
  if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
    throw new AppError(400, ErrorCode.INVALID_CREDENTIALS, 'Current password is incorrect');
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.newPassword) } }),
    // Changing the password signs out every other device.
    prisma.session.deleteMany({ where: { userId: user.id, id: { not: session.id } } }),
  ]);
  await audit(req, { action: 'user.password_change', entityType: 'user', entityId: user.id, summary: `${user.name} changed their password` });
  res.status(204).end();
});

/** "Sign in as admin": platform admins re-enter their password to unlock /platform routes for a while. */
authRouter.post('/admin-session', requireAuth, authLimiter, async (req, res) => {
  const { user, session } = auth(req);
  const { password: pw } = z.object({ password: z.string().min(1).max(200) }).parse(req.body);
  if (user.platformRole !== 'PLATFORM_ADMIN') throw new AppError(403, ErrorCode.FORBIDDEN, 'Platform admins only');
  if (!(await verifyPassword(pw, user.passwordHash))) throw new AppError(401, ErrorCode.INVALID_CREDENTIALS, 'Password is incorrect');
  const adminUntil = new Date(Date.now() + env.ADMIN_SESSION_MINUTES * 60_000);
  await prisma.session.update({ where: { id: session.id }, data: { adminUntil } });
  await audit(req, { action: 'platform.admin_sign_in', entityType: 'user', entityId: user.id, summary: `${user.name} signed in as platform admin` });
  await respondWithMe(req, res);
});

authRouter.delete('/admin-session', requireAuth, async (req, res) => {
  await prisma.session.update({ where: { id: auth(req).session.id }, data: { adminUntil: null } });
  await respondWithMe(req, res);
});
