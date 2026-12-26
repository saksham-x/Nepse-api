import { Router, type Request } from 'express';
import type { Prisma, Role } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { AppError, ErrorCode } from '../../common/errors/app-error.js';
import { audit, serializeAudit } from '../audit/audit.js';
import { auth, requireAuth } from '../auth/auth.middleware.js';
import { hashPassword } from '../auth/password.js';
import { notify } from '../notifications/notify.js';
import { mailMode, sendMail, sendMailInBackground, verifyMail } from '../mail/mailer.js';
import { approvedEmail, rejectedEmail, testEmail } from '../mail/templates.js';
import { memberRoleBody, setMemberRole } from '../portfolios/admin.routes.js';
import { idOf } from '../portfolios/portfolio.access.js';
import { num } from '../portfolios/portfolio.service.js';
import { DEFAULT_ROLE_KEY, PERMISSIONS, SYSTEM_ROLES } from './permissions.js';
import { can, platformRoleFor, requirePermission } from './rbac.js';

export const consoleRouter = Router();
consoleRouter.use(requireAuth);

const conflict = (message: string) => new AppError(409, ErrorCode.INVALID_STATE, message);
const notFound = (what: string) => AppError.notFound(ErrorCode.NOT_FOUND, `${what} not found`);

const roleWithPerms = { permissions: { include: { permission: true } }, _count: { select: { users: true } } } as const;
type RoleWithPerms = Prisma.RoleGetPayload<{ include: typeof roleWithPerms }>;

function serializeRole(r: RoleWithPerms, allPermissionKeys: string[]) {
  const isAdmin = r.key === SYSTEM_ROLES.ADMIN;
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    isSystem: r.isSystem,
    locked: isAdmin,
    permissions: isAdmin ? allPermissionKeys : r.permissions.map((rp) => rp.permission.key).sort(),
    userCount: r._count.users,
    createdAt: r.createdAt.toISOString(),
  };
}

const userInclude = {
  role: { select: { id: true, key: true, name: true } },
  memberships: { where: { status: 'ACTIVE' as const }, select: { role: true } },
} as const;
type UserRow = Prisma.UserGetPayload<{ include: typeof userInclude }>;

type JoinRequest = { invitationId: number; portfolioId: number; portfolioName: string; requestedBy: string | null; createdAt: string };

async function joinRequestsFor(emails: string[]): Promise<Map<string, JoinRequest[]>> {
  const map = new Map<string, JoinRequest[]>();
  if (emails.length === 0) return map;
  const rows = await prisma.invitation.findMany({ where: { email: { in: emails }, status: 'PENDING', autoJoin: true }, include: { portfolio: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
  const by = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.invitedById))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  for (const r of rows) {
    map.set(r.email, [...(map.get(r.email) ?? []), { invitationId: r.id, portfolioId: r.portfolioId, portfolioName: r.portfolio.name, requestedBy: by.get(r.invitedById) ?? null, createdAt: r.createdAt.toISOString() }]);
  }
  return map;
}

async function serializeUsers(rows: UserRow[]) {
  const requests = await joinRequestsFor(rows.filter((u) => u.status === 'PENDING').map((u) => u.email));
  return rows.map((u) => ({ ...serializeUser(u), joinRequests: requests.get(u.email) ?? [] }));
}

function serializeUser(u: UserRow) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    status: u.status,
    role: u.role,
    groups: u.memberships.length,
    managedGroups: u.memberships.filter((m) => m.role === 'ADMIN').length,
    rejectionReason: u.rejectionReason,
    approvedAt: u.approvedAt?.toISOString() ?? null,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

async function assertCanAssign(req: Request, role: Role): Promise<void> {
  const { access } = auth(req);
  if (access.isAdmin) return;
  if (role.key === SYSTEM_ROLES.ADMIN) throw new AppError(403, ErrorCode.FORBIDDEN, 'Only admins can give someone the admin role');
  const keys = await prisma.rolePermission.findMany({ where: { roleId: role.id }, select: { permission: { select: { key: true } } } });
  const extra = keys.map((k) => k.permission.key).find((k) => !access.permissions.has(k));
  if (extra) throw new AppError(403, ErrorCode.FORBIDDEN, `The ${role.name} role has "${extra}", which you don't have yourself`);
}

function assertCanGrant(req: Request, permissionKeys: string[]): void {
  const { access } = auth(req);
  if (access.isAdmin) return;
  const extra = permissionKeys.find((k) => !access.permissions.has(k));
  if (extra) throw new AppError(403, ErrorCode.FORBIDDEN, `You can't grant "${extra}" because you don't have it yourself`);
}

function assertCanTouch(req: Request, target: { id: number; role: { key: string } | null }): void {
  const { user, access } = auth(req);
  if (target.id === user.id) throw conflict("You can't change your own account here. Use your profile instead.");
  if (target.role?.key === SYSTEM_ROLES.ADMIN && !access.isAdmin) throw new AppError(403, ErrorCode.FORBIDDEN, "Only admins can change an admin's account");
}

async function assertNotLastAdmin(userId: number): Promise<void> {
  const admins = await prisma.user.findMany({ where: { status: 'ACTIVE', role: { key: SYSTEM_ROLES.ADMIN } }, select: { id: true } });
  if (admins.length === 1 && admins[0]!.id === userId) throw conflict('This is the only active admin. Make someone else an admin first.');
}

async function findRole(roleId: number | undefined): Promise<Role> {
  const role = roleId ? await prisma.role.findUnique({ where: { id: roleId } }) : await prisma.role.findUnique({ where: { key: DEFAULT_ROLE_KEY } });
  if (!role) throw roleId ? notFound('Role') : conflict('The default "user" role is missing. Run npm run db:seed:admin in mero-investment-api.');
  return role;
}

consoleRouter.get('/stats', requirePermission(PERMISSIONS.DASHBOARD_VIEW), async (_req, res) => {
  const since30d = new Date(Date.now() - 30 * 86_400_000);
  const [byStatus, roles, noRole, groups, groupsByType, memberships, pendingInvitations, newUsers30d, pendingUsers, recent] = await Promise.all([
    prisma.user.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.role.findMany({ select: { id: true, key: true, name: true, _count: { select: { users: true } } }, orderBy: { id: 'asc' } }),
    prisma.user.count({ where: { roleId: null, status: 'ACTIVE' } }),
    prisma.portfolio.count(),
    prisma.portfolio.groupBy({ by: ['type'], _count: { _all: true } }),
    prisma.membership.count({ where: { status: 'ACTIVE' } }),
    prisma.invitation.count({ where: { status: 'PENDING' } }),
    prisma.user.count({ where: { createdAt: { gte: since30d } } }),
    prisma.user.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 5, include: userInclude }),
    prisma.auditLog.findMany({ orderBy: { id: 'desc' }, take: 10 }),
  ]);
  const latest = await prisma.$queryRaw<{ total: string | null }[]>`
    SELECT SUM(s.total_value) AS total FROM nav_snapshots s
    JOIN (SELECT portfolio_id, MAX(date) AS d FROM nav_snapshots GROUP BY portfolio_id) m
      ON m.portfolio_id = s.portfolio_id AND m.d = s.date`;
  const status = Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])) as Record<string, number>;
  res.json({
    data: {
      users: {
        total: byStatus.reduce((a, b) => a + b._count._all, 0),
        pending: status.PENDING ?? 0,
        active: status.ACTIVE ?? 0,
        suspended: status.SUSPENDED ?? 0,
        rejected: status.REJECTED ?? 0,
        new30d: newUsers30d,
        withoutRole: noRole,
      },
      roles: roles.map((r) => ({ id: r.id, key: r.key, name: r.name, users: r._count.users })),
      groups: { total: groups, byType: Object.fromEntries(groupsByType.map((g) => [g.type, g._count._all])), memberships, pendingInvitations },
      aum: Number(latest[0]?.total ?? 0),
      pendingUsers: await serializeUsers(pendingUsers),
      recentActivity: recent.map(serializeAudit),
    },
  });
});

const emailField = z.string().trim().toLowerCase().email().max(255);
const passwordField = z.string().min(8, 'Password must be at least 8 characters').max(200);
const phoneField = z
  .string()
  .trim()
  .max(30)
  .regex(/^(\+?[0-9][0-9 -]{5,28})?$/, 'Enter a valid phone number');

async function assertEmailFree(email: string, exceptId?: number): Promise<void> {
  const taken = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (taken && taken.id !== exceptId) throw new AppError(409, ErrorCode.EMAIL_TAKEN, `An account with ${email} already exists`);
}

const userQuery = z.object({
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED']).optional(),
  roleId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

consoleRouter.get('/users', requirePermission(PERMISSIONS.USERS_VIEW), async (req, res) => {
  const q = userQuery.parse(req.query);
  const where: Prisma.UserWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.roleId ? { roleId: q.roleId } : {}),
    ...(q.search ? { OR: [{ email: { contains: q.search } }, { name: { contains: q.search } }, { phone: { contains: q.search } }] } : {}),
  };
  const [rows, total, counts] = await Promise.all([
    prisma.user.findMany({ where, include: userInclude, orderBy: q.status === 'PENDING' ? { createdAt: 'asc' } : { createdAt: 'desc' }, take: q.limit, skip: q.offset }),
    prisma.user.count({ where }),
    prisma.user.groupBy({ by: ['status'], _count: { _all: true } }),
  ]);
  res.json({
    data: await serializeUsers(rows),
    meta: { total, limit: q.limit, offset: q.offset, counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])) },
  });
});

const userCreate = z.object({
  name: z.string().trim().min(1).max(120),
  email: emailField,
  phone: phoneField.nullable().optional(),
  password: passwordField,
  roleId: z.number().int().positive().optional(),
  status: z.enum(['ACTIVE', 'PENDING']).default('ACTIVE'),
});

consoleRouter.post('/users', requirePermission(PERMISSIONS.USERS_CREATE), async (req, res) => {
  const body = userCreate.parse(req.body);
  await assertEmailFree(body.email);
  const role = body.status === 'ACTIVE' ? await findRole(body.roleId) : null;
  if (role) await assertCanAssign(req, role);
  const user = await prisma.user.create({
    data: {
      name: body.name,
      email: body.email,
      phone: body.phone || null,
      passwordHash: await hashPassword(body.password),
      status: body.status,
      ...(role ? { roleId: role.id, platformRole: platformRoleFor(role.key), approvedAt: new Date(), approvedById: auth(req).user.id } : {}),
    },
    include: userInclude,
  });
  await audit(req, { action: 'user.create', entityType: 'user', entityId: user.id, summary: `Created ${user.email}${role ? ` as ${role.name}` : ' (pending approval)'}` });
  res.status(201).json({ data: serializeUser(user) });
});

consoleRouter.get('/users/:userId', requirePermission(PERMISSIONS.USERS_VIEW), async (req, res) => {
  const id = idOf(req.params.userId);
  const user = await prisma.user.findUnique({ where: { id }, include: userInclude });
  if (!user) throw notFound('User');
  const [memberships, history] = await Promise.all([
    prisma.membership.findMany({ where: { userId: id }, include: { portfolio: { select: { id: true, name: true, type: true, status: true } } }, orderBy: { joinedAt: 'desc' } }),
    prisma.auditLog.findMany({ where: { entityType: 'user', entityId: String(id) }, orderBy: { id: 'desc' }, take: 20 }),
  ]);
  res.json({
    data: {
      ...(await serializeUsers([user]))[0]!,
      memberships: memberships.map((m) => ({ portfolioId: m.portfolio.id, name: m.portfolio.name, type: m.portfolio.type, portfolioStatus: m.portfolio.status, role: m.role, status: m.status, joinedAt: m.joinedAt.toISOString() })),
      history: history.map(serializeAudit),
    },
  });
});

consoleRouter.post('/users/:userId/approve', requirePermission(PERMISSIONS.USERS_APPROVE), async (req, res) => {
  const id = idOf(req.params.userId);
  const { roleId } = z.object({ roleId: z.number().int().positive().optional() }).parse(req.body ?? {});
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw notFound('User');
  if (user.status !== 'PENDING' && user.status !== 'REJECTED') throw conflict(`${user.email} is already ${user.status.toLowerCase()}`);
  const role = await findRole(roleId);
  await assertCanAssign(req, role);
  const requests = await prisma.invitation.findMany({ where: { email: user.email, status: 'PENDING', autoJoin: true }, include: { portfolio: true } });
  const joined = await prisma.$transaction(async (db) => {
    await db.user.update({
      where: { id },
      data: { status: 'ACTIVE', roleId: role.id, platformRole: platformRoleFor(role.key), approvedAt: new Date(), approvedById: auth(req).user.id, rejectionReason: null },
    });
    const done: typeof requests = [];
    for (const r of requests) {
      if (r.portfolio.status !== 'ACTIVE') continue;
      const m = await joinGroup(db, r.portfolioId, id, r.role, user.email).catch(() => null);
      if (!m) continue;
      done.push(r);
      await audit(req, { portfolioId: r.portfolioId, action: 'member.join', entityType: 'membership', entityId: m.id, summary: `${user.name} joined as ${r.role.toLowerCase()} after an admin approved the account` }, db);
    }
    return done;
  });
  const groupNames = joined.map((r) => r.portfolio.name).join(', ');
  await notify([id], { type: 'GENERAL', title: 'Your account is approved', body: `Welcome! You have the ${role.name} role.${groupNames ? ` You are now a member of ${groupNames}.` : ''}`, link: '/app' });
  for (const r of joined) {
    await notify([r.invitedById], { type: 'GENERAL', portfolioId: r.portfolioId, title: `${user.name} joined ${r.portfolio.name}`, body: `An admin approved ${user.email}, so they are now in the group.` }).catch(() => undefined);
  }
  const pendingInvites = await prisma.invitation.count({ where: { email: user.email, status: 'PENDING' } });
  sendMailInBackground(approvedEmail({ to: user.email, name: user.name, roleName: role.name, pendingInvites }));
  await audit(req, { action: 'user.approve', entityType: 'user', entityId: id, summary: `Approved ${user.email} as ${role.name}${groupNames ? ` and added them to ${groupNames}` : ''}` });
  res.status(204).end();
});

consoleRouter.post('/users/:userId/reject', requirePermission(PERMISSIONS.USERS_APPROVE), async (req, res) => {
  const id = idOf(req.params.userId);
  const { reason } = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw notFound('User');
  if (user.status !== 'PENDING') throw conflict(`Only pending sign-ups can be rejected; ${user.email} is ${user.status.toLowerCase()}`);
  await prisma.$transaction([
    prisma.user.update({ where: { id }, data: { status: 'REJECTED', rejectionReason: reason || null, approvedById: auth(req).user.id } }),
    prisma.session.deleteMany({ where: { userId: id } }),
  ]);
  const requests = await prisma.invitation.findMany({ where: { email: user.email, status: 'PENDING', autoJoin: true }, include: { portfolio: { select: { name: true } } } });
  if (requests.length) {
    await prisma.invitation.updateMany({ where: { id: { in: requests.map((r) => r.id) } }, data: { status: 'REVOKED', respondedAt: new Date() } });
    for (const r of requests) {
      await notify([r.invitedById], { type: 'GENERAL', portfolioId: r.portfolioId, title: `${user.name} was not approved`, body: `An admin rejected ${user.email}, so they were not added to ${r.portfolio.name}.${reason ? ` Reason: ${reason}` : ''}` }).catch(() => undefined);
    }
  }
  sendMailInBackground(rejectedEmail({ to: user.email, name: user.name, reason: reason || null }));
  await audit(req, { action: 'user.reject', entityType: 'user', entityId: id, summary: `Rejected the sign-up of ${user.email}${reason ? `: ${reason}` : ''}` });
  res.status(204).end();
});

const userPatch = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    email: emailField.optional(),
    phone: phoneField.nullable().optional(),
    roleId: z.number().int().positive().optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

consoleRouter.patch('/users/:userId', requirePermission(PERMISSIONS.USERS_UPDATE), async (req, res) => {
  const id = idOf(req.params.userId);
  const body = userPatch.parse(req.body);
  const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
  if (!user) throw notFound('User');
  assertCanTouch(req, user);
  if (body.status && user.status !== 'ACTIVE' && user.status !== 'SUSPENDED') throw conflict('Approve or reject this sign-up first');

  const data: Prisma.UserUncheckedUpdateInput = {};
  const changes: string[] = [];
  if (body.name !== undefined && body.name !== user.name) (data.name = body.name), changes.push(`name → ${body.name}`);
  if (body.email !== undefined && body.email !== user.email) {
    await assertEmailFree(body.email, id);
    data.email = body.email;
    changes.push(`email → ${body.email}`);
  }
  if (body.phone !== undefined && (body.phone || null) !== user.phone) (data.phone = body.phone || null), changes.push(`phone → ${body.phone || 'none'}`);
  if (body.roleId !== undefined && body.roleId !== user.roleId) {
    const role = await findRole(body.roleId);
    await assertCanAssign(req, role);
    if (user.role?.key === SYSTEM_ROLES.ADMIN) await assertNotLastAdmin(id);
    data.roleId = role.id;
    data.platformRole = platformRoleFor(role.key);
    changes.push(`role ${user.role?.name ?? 'none'} → ${role.name}`);
  }
  if (body.status !== undefined && body.status !== user.status) {
    if (body.status === 'SUSPENDED' && user.role?.key === SYSTEM_ROLES.ADMIN) await assertNotLastAdmin(id);
    data.status = body.status;
    changes.push(body.status === 'SUSPENDED' ? 'suspended' : 'reactivated');
  }
  if (changes.length === 0) return void res.status(204).end();

  await prisma.$transaction([
    prisma.user.update({ where: { id }, data }),
    ...(data.status === 'SUSPENDED' ? [prisma.session.deleteMany({ where: { userId: id } })] : []),
  ]);
  await audit(req, { action: 'user.update', entityType: 'user', entityId: id, summary: `Updated ${user.email}: ${changes.join(', ')}` });
  res.status(204).end();
});

consoleRouter.post('/users/:userId/password', requirePermission(PERMISSIONS.USERS_UPDATE), async (req, res) => {
  const id = idOf(req.params.userId);
  const { password } = z.object({ password: passwordField }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { id }, include: { role: true } });
  if (!user) throw notFound('User');
  assertCanTouch(req, user);
  await prisma.$transaction([
    prisma.user.update({ where: { id }, data: { passwordHash: await hashPassword(password) } }),
    prisma.session.deleteMany({ where: { userId: id } }),
  ]);
  await notify([id], { type: 'GENERAL', title: 'Your password was changed', body: 'An administrator set a new password for your account. Use it the next time you sign in.' });
  await audit(req, { action: 'user.password_reset', entityType: 'user', entityId: id, summary: `Set a new password for ${user.email}` });
  res.status(204).end();
});

consoleRouter.delete('/users/:userId', requirePermission(PERMISSIONS.USERS_DELETE), async (req, res) => {
  const id = idOf(req.params.userId);
  const user = await prisma.user.findUnique({ where: { id }, include: { role: true, memberships: { where: { status: 'ACTIVE' } } } });
  if (!user) throw notFound('User');
  assertCanTouch(req, user);
  if (user.role?.key === SYSTEM_ROLES.ADMIN) await assertNotLastAdmin(id);
  if (user.memberships.length > 0) {
    throw conflict(`${user.email} is still in ${user.memberships.length} group(s). Remove them from those groups first, or suspend the account.`);
  }
  const anyUnits = await prisma.unitEntry.count({ where: { membership: { userId: id } } });
  if (anyUnits > 0) {
    await prisma.$transaction([
      prisma.user.update({ where: { id }, data: { email: `deleted-${id}@deleted.invalid`, name: 'Deleted user', phone: null, status: 'SUSPENDED', roleId: null, platformRole: 'USER', passwordHash: '!' } }),
      prisma.session.deleteMany({ where: { userId: id } }),
    ]);
  } else {
    await prisma.user.delete({ where: { id } });
  }
  await audit(req, { action: 'user.delete', entityType: 'user', entityId: id, summary: `Deleted ${user.email}${anyUnits ? ' (anonymized, history kept)' : ''}` });
  res.status(204).end();
});

const allPermissionKeys = async () => (await prisma.permission.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((p) => p.key);

async function permissionIdsFor(keys: string[]): Promise<number[]> {
  const unique = [...new Set(keys)];
  const rows = await prisma.permission.findMany({ where: { key: { in: unique } }, select: { id: true, key: true } });
  const unknown = unique.filter((k) => !rows.some((r) => r.key === k));
  if (unknown.length) throw new AppError(400, ErrorCode.VALIDATION_ERROR, `Unknown permission(s): ${unknown.join(', ')}`);
  return rows.map((r) => r.id);
}

consoleRouter.get('/roles', requirePermission(PERMISSIONS.ROLES_VIEW), async (_req, res) => {
  const [roles, keys] = await Promise.all([prisma.role.findMany({ include: roleWithPerms, orderBy: [{ isSystem: 'desc' }, { id: 'asc' }] }), allPermissionKeys()]);
  res.json({ data: roles.map((r) => serializeRole(r, keys)) });
});

consoleRouter.get('/roles/assignable', requirePermission(PERMISSIONS.USERS_VIEW), async (req, res) => {
  const { access } = auth(req);
  const roles = await prisma.role.findMany({ include: { permissions: { include: { permission: { select: { key: true } } } } }, orderBy: [{ isSystem: 'desc' }, { id: 'asc' }] });
  const ok = roles.filter((r) => access.isAdmin || (r.key !== SYSTEM_ROLES.ADMIN && r.permissions.every((p) => access.permissions.has(p.permission.key))));
  res.json({ data: ok.map((r) => ({ id: r.id, key: r.key, name: r.name, description: r.description })) });
});

const roleKey = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{1,49}$/, 'Use 2-50 lowercase letters, digits, - or _, starting with a letter');
const roleBody = z.object({
  name: z.string().trim().min(2).max(80),
  key: roleKey.optional(),
  description: z.string().trim().max(255).nullable().optional(),
  permissions: z.array(z.string().max(80)).max(200).default([]),
});

consoleRouter.post('/roles', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const body = roleBody.parse(req.body);
  const key = body.key ?? roleKey.parse(body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'role');
  if (await prisma.role.findUnique({ where: { key } })) throw conflict(`A role with the key "${key}" already exists`);
  assertCanGrant(req, body.permissions);
  const ids = await permissionIdsFor(body.permissions);
  const role = await prisma.role.create({
    data: { key, name: body.name, description: body.description ?? null, permissions: { create: ids.map((permissionId) => ({ permissionId })) } },
    include: roleWithPerms,
  });
  await audit(req, { action: 'role.create', entityType: 'role', entityId: role.id, summary: `Created role ${role.name} with ${ids.length} permission(s)`, data: { permissions: body.permissions } });
  res.status(201).json({ data: serializeRole(role, await allPermissionKeys()) });
});

consoleRouter.patch('/roles/:roleId', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const id = idOf(req.params.roleId);
  const body = roleBody.omit({ key: true }).partial().parse(req.body);
  const role = await prisma.role.findUnique({ where: { id }, include: roleWithPerms });
  if (!role) throw notFound('Role');
  if (role.key === SYSTEM_ROLES.ADMIN) {
    if (body.permissions) throw conflict('The admin role always has every permission');
    if (!auth(req).access.isAdmin) throw new AppError(403, ErrorCode.FORBIDDEN, 'Only admins can edit the admin role');
  }
  const before = role.permissions.map((rp) => rp.permission.key);
  let ids: number[] | undefined;
  if (body.permissions) {
    const changed = [...body.permissions.filter((k) => !before.includes(k)), ...before.filter((k) => !body.permissions!.includes(k))];
    assertCanGrant(req, changed);
    ids = await permissionIdsFor(body.permissions);
  }
  await prisma.$transaction(async (db) => {
    await db.role.update({
      where: { id },
      data: { ...(body.name !== undefined ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}) },
    });
    if (ids) {
      await db.rolePermission.deleteMany({ where: { roleId: id } });
      if (ids.length) await db.rolePermission.createMany({ data: ids.map((permissionId) => ({ roleId: id, permissionId })) });
    }
  });
  const added = body.permissions?.filter((k) => !before.includes(k)) ?? [];
  const removed = body.permissions ? before.filter((k) => !body.permissions!.includes(k)) : [];
  await audit(req, {
    action: 'role.update',
    entityType: 'role',
    entityId: id,
    summary: `Updated role ${body.name ?? role.name}${added.length ? `; added ${added.join(', ')}` : ''}${removed.length ? `; removed ${removed.join(', ')}` : ''}`,
  });
  const updated = await prisma.role.findUniqueOrThrow({ where: { id }, include: roleWithPerms });
  res.json({ data: serializeRole(updated, await allPermissionKeys()) });
});

consoleRouter.delete('/roles/:roleId', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const id = idOf(req.params.roleId);
  const role = await prisma.role.findUnique({ where: { id }, include: { _count: { select: { users: true } } } });
  if (!role) throw notFound('Role');
  if (role.isSystem) throw conflict(`${role.name} is a built-in role and can't be deleted`);
  if (role._count.users > 0) throw conflict(`${role._count.users} user(s) still have the ${role.name} role. Give them another role first.`);
  await prisma.role.delete({ where: { id } });
  await audit(req, { action: 'role.delete', entityType: 'role', entityId: id, summary: `Deleted role ${role.name}` });
  res.status(204).end();
});

consoleRouter.get('/permissions', requirePermission(PERMISSIONS.ROLES_VIEW), async (_req, res) => {
  const rows = await prisma.permission.findMany({ include: { _count: { select: { roles: true } } }, orderBy: [{ group: 'asc' }, { key: 'asc' }] });
  res.json({ data: rows.map((p) => ({ id: p.id, key: p.key, group: p.group, description: p.description, isSystem: p.isSystem, roleCount: p._count.roles })) });
});

const permissionKey = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'Use dotted lowercase words, e.g. reports.export');

consoleRouter.post('/permissions', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const body = z.object({ key: permissionKey.pipe(z.string().max(80)), group: z.string().trim().min(1).max(60), description: z.string().trim().max(255).nullable().optional() }).parse(req.body);
  if (await prisma.permission.findUnique({ where: { key: body.key } })) throw conflict(`The permission "${body.key}" already exists`);
  const p = await prisma.permission.create({ data: { key: body.key, group: body.group, description: body.description ?? null } });
  const adminRole = await prisma.role.findUnique({ where: { key: SYSTEM_ROLES.ADMIN } });
  if (adminRole) await prisma.rolePermission.create({ data: { roleId: adminRole.id, permissionId: p.id } });
  await audit(req, { action: 'permission.create', entityType: 'permission', entityId: p.id, summary: `Created permission ${p.key}` });
  res.status(201).json({ data: { id: p.id, key: p.key, group: p.group, description: p.description, isSystem: p.isSystem, roleCount: adminRole ? 1 : 0 } });
});

consoleRouter.patch('/permissions/:permissionId', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const id = idOf(req.params.permissionId);
  const body = z.object({ group: z.string().trim().min(1).max(60).optional(), description: z.string().trim().max(255).nullable().optional() }).parse(req.body);
  const p = await prisma.permission.findUnique({ where: { id } });
  if (!p) throw notFound('Permission');
  if (p.isSystem) throw conflict(`${p.key} is built in; its text comes from the code`);
  await prisma.permission.update({ where: { id }, data: body });
  await audit(req, { action: 'permission.update', entityType: 'permission', entityId: id, summary: `Updated permission ${p.key}` });
  res.status(204).end();
});

consoleRouter.delete('/permissions/:permissionId', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const id = idOf(req.params.permissionId);
  const p = await prisma.permission.findUnique({ where: { id } });
  if (!p) throw notFound('Permission');
  if (p.isSystem) throw conflict(`${p.key} is checked by the API and can't be deleted`);
  await prisma.permission.delete({ where: { id } });
  await audit(req, { action: 'permission.delete', entityType: 'permission', entityId: id, summary: `Deleted permission ${p.key}` });
  res.status(204).end();
});

consoleRouter.get('/my-groups', async (req, res) => {
  const { user } = auth(req);
  const memberships = await prisma.membership.findMany({
    where: { userId: user.id, status: 'ACTIVE' },
    orderBy: { joinedAt: 'asc' },
    include: {
      portfolio: {
        include: {
          _count: { select: { memberships: { where: { status: 'ACTIVE' } }, invitations: { where: { status: 'PENDING' } }, deposits: { where: { status: 'PENDING' } }, exitRequests: { where: { status: 'REQUESTED' } } } },
          navSnapshots: { orderBy: { date: 'desc' }, take: 1 },
        },
      },
    },
  });
  res.json({
    data: memberships.map((m) => {
      const p = m.portfolio;
      const runs = m.role !== 'MEMBER';
      return {
        portfolioId: p.id,
        membershipId: m.id,
        name: p.name,
        type: p.type,
        status: p.status,
        role: m.role,
        joinedAt: m.joinedAt.toISOString(),
        members: p._count.memberships,
        contributionAmount: num(p.contributionAmount),
        value: p.navSnapshots[0] ? num(p.navSnapshots[0].totalValue) : 0,
        pendingDeposits: runs ? p._count.deposits : 0,
        pendingInvitations: runs ? p._count.invitations : 0,
        pendingExits: m.role === 'ADMIN' ? p._count.exitRequests : 0,
      };
    }),
  });
});

consoleRouter.patch('/groups/:portfolioId/members/:membershipId', requirePermission(PERMISSIONS.GROUPS_ASSIGN_ROLES), async (req, res) => {
  const portfolioId = idOf(req.params.portfolioId);
  const { role } = memberRoleBody.parse(req.body);
  if (!(await prisma.portfolio.findUnique({ where: { id: portfolioId } }))) throw notFound('Group');
  await setMemberRole(req, portfolioId, idOf(req.params.membershipId), role);
  res.status(204).end();
});

// --- group members --------------------------------------------------------------

const groupRole = z.enum(['ADMIN', 'LEADER', 'MEMBER']).default('MEMBER');

/** Platform admins (groups.add_members) may add to any group; otherwise only the group's own managers. */
async function manageableGroup(req: Request, portfolioId: number) {
  const portfolio = await prisma.portfolio.findUnique({ where: { id: portfolioId } });
  if (!portfolio) throw notFound('Group');
  const direct = can(req, PERMISSIONS.GROUPS_ADD_MEMBERS);
  if (!direct) {
    const own = await prisma.membership.findUnique({ where: { portfolioId_userId: { portfolioId, userId: auth(req).user.id } } });
    if (own?.status !== 'ACTIVE' || own.role !== 'ADMIN') throw new AppError(403, ErrorCode.FORBIDDEN, 'Only this group\'s managers can add members');
  }
  if (portfolio.status !== 'ACTIVE') throw new AppError(403, ErrorCode.PORTFOLIO_SUSPENDED, 'This group is suspended');
  if (portfolio.type === 'SOLO') throw conflict('Solo portfolios have only one member. Change the type in Settings first.');
  return { portfolio, direct };
}

function assertGroupRole(req: Request, role: 'ADMIN' | 'LEADER' | 'MEMBER'): void {
  if (role !== 'MEMBER' && !can(req, PERMISSIONS.GROUPS_ASSIGN_ROLES)) {
    throw new AppError(403, ErrorCode.FORBIDDEN, 'You can add people as investors only. An admin sets group roles.', { permission: PERMISSIONS.GROUPS_ASSIGN_ROLES });
  }
}

async function joinGroup(db: Prisma.TransactionClient, portfolioId: number, userId: number, role: 'ADMIN' | 'LEADER' | 'MEMBER', email: string) {
  const existing = await db.membership.findUnique({ where: { portfolioId_userId: { portfolioId, userId } } });
  if (existing?.status === 'ACTIVE') throw conflict(`${email} is already a member of this group`);
  const membership = existing
    ? await db.membership.update({ where: { id: existing.id }, data: { status: 'ACTIVE', role, joinedAt: new Date(), leftAt: null } })
    : await db.membership.create({ data: { portfolioId, userId, role } });
  await db.invitation.updateMany({ where: { portfolioId, email, status: 'PENDING' }, data: { status: 'ACCEPTED', respondedAt: new Date() } });
  return membership;
}

const approverIds = async () =>
  (
    await prisma.user.findMany({
      where: { status: 'ACTIVE', role: { OR: [{ key: SYSTEM_ROLES.ADMIN }, { permissions: { some: { permission: { key: PERMISSIONS.USERS_APPROVE } } } }] } },
      select: { id: true },
    })
  ).map((u) => u.id);

consoleRouter.get('/groups/:portfolioId/candidates', requirePermission(PERMISSIONS.GROUPS_ADD_MEMBERS), async (req, res) => {
  const portfolioId = idOf(req.params.portfolioId);
  const { search } = z.object({ search: z.string().trim().max(100).optional() }).parse(req.query);
  const rows = await prisma.user.findMany({
    where: {
      status: 'ACTIVE',
      memberships: { none: { portfolioId, status: 'ACTIVE' } },
      ...(search ? { OR: [{ email: { contains: search } }, { name: { contains: search } }, { phone: { contains: search } }] } : {}),
    },
    include: { role: { select: { id: true, key: true, name: true } } },
    orderBy: { name: 'asc' },
    take: 20,
  });
  res.json({ data: rows.map((u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role })) });
});

consoleRouter.post('/groups/:portfolioId/members', requirePermission(PERMISSIONS.GROUPS_ADD_MEMBERS), async (req, res) => {
  const { portfolio } = await manageableGroup(req, idOf(req.params.portfolioId));
  const body = z.object({ userId: z.number().int().positive(), role: groupRole }).parse(req.body);
  assertGroupRole(req, body.role);
  const user = await prisma.user.findUnique({ where: { id: body.userId } });
  if (!user) throw notFound('User');
  if (user.status !== 'ACTIVE') throw conflict(`${user.email} isn't active. Approve or reactivate the account first.`);
  const membership = await prisma.$transaction((db) => joinGroup(db, portfolio.id, user.id, body.role, user.email));
  await notify([user.id], { type: 'GENERAL', portfolioId: portfolio.id, title: `You were added to ${portfolio.name}`, body: `${auth(req).user.name} added you as ${body.role.toLowerCase()}.`, link: '/app' });
  await audit(req, { portfolioId: portfolio.id, action: 'member.add', entityType: 'membership', entityId: membership.id, summary: `Added ${user.name} (${user.email}) as ${body.role.toLowerCase()}` });
  res.status(201).json({ data: { status: 'added', userId: user.id, membershipId: membership.id } });
});

const newMember = z.object({
  name: z.string().trim().min(1).max(120),
  email: emailField,
  phone: phoneField.nullable().optional(),
  password: passwordField,
  role: groupRole,
});

/**
 * Adds a brand-new user to a group. With groups.add_members the account is
 * active and joins at once; otherwise it waits, as a pending sign-up with the
 * user role, until an admin approves it, and then joins automatically.
 */
consoleRouter.post('/groups/:portfolioId/members/new', async (req, res) => {
  const { portfolio, direct } = await manageableGroup(req, idOf(req.params.portfolioId));
  const body = newMember.parse(req.body);
  const role = direct ? body.role : 'MEMBER';
  assertGroupRole(req, role);
  const me = auth(req).user;
  const existing = await prisma.user.findUnique({ where: { email: body.email } });

  if (direct) {
    if (existing) throw new AppError(409, ErrorCode.EMAIL_TAKEN, `${body.email} already has an account. Add them as an existing user instead.`);
    const userRole = await findRole(undefined);
    const { user, membership } = await prisma.$transaction(async (db) => {
      const user = await db.user.create({
        data: {
          name: body.name,
          email: body.email,
          phone: body.phone || null,
          passwordHash: await hashPassword(body.password),
          status: 'ACTIVE',
          roleId: userRole.id,
          platformRole: platformRoleFor(userRole.key),
          approvedAt: new Date(),
          approvedById: me.id,
        },
      });
      return { user, membership: await joinGroup(db, portfolio.id, user.id, role, user.email) };
    });
    await audit(req, { action: 'user.create', entityType: 'user', entityId: user.id, summary: `Created ${user.email} as ${userRole.name} and added them to ${portfolio.name}` });
    await audit(req, { portfolioId: portfolio.id, action: 'member.add', entityType: 'membership', entityId: membership.id, summary: `Added new user ${user.name} (${user.email}) as ${role.toLowerCase()}` });
    res.status(201).json({ data: { status: 'added', userId: user.id, membershipId: membership.id } });
    return;
  }

  if (existing && existing.status !== 'PENDING') {
    throw new AppError(409, ErrorCode.EMAIL_TAKEN, `${body.email} already has an account. Invite them by email instead.`);
  }
  if (existing && (await prisma.invitation.findFirst({ where: { portfolioId: portfolio.id, email: body.email, status: 'PENDING' } }))) {
    throw conflict(`${body.email} is already waiting to join this group`);
  }
  const user = await prisma.$transaction(async (db) => {
    const user = existing ?? (await db.user.create({ data: { name: body.name, email: body.email, phone: body.phone || null, passwordHash: await hashPassword(body.password), status: 'PENDING' } }));
    await db.invitation.create({ data: { portfolioId: portfolio.id, email: body.email, role: 'MEMBER', invitedById: me.id, autoJoin: true } });
    return user;
  });
  await notify(await approverIds(), {
    type: 'GENERAL',
    title: 'New member waiting for approval',
    body: `${me.name} added ${user.name} (${user.email}) to ${portfolio.name}. Approve the account under Users and they join the group.`,
  }).catch((err: unknown) => req.log.warn({ err }, 'could not notify approvers'));
  if (!existing) await audit(req, { action: 'user.create', entityType: 'user', entityId: user.id, summary: `${me.name} requested an account for ${user.email} to join ${portfolio.name}` });
  await audit(req, { portfolioId: portfolio.id, action: 'member.request', entityType: 'user', entityId: user.id, summary: `Asked an admin to approve ${user.name} (${user.email}) as a new investor` });
  res.status(201).json({ data: { status: 'pending', userId: user.id } });
});

consoleRouter.get('/groups', requirePermission(PERMISSIONS.GROUPS_VIEW_ALL), async (req, res) => {
  const q = z.object({ search: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
  const rows = await prisma.portfolio.findMany({
    where: q.search ? { name: { contains: q.search } } : {},
    orderBy: { createdAt: 'desc' },
    take: q.limit,
    include: {
      _count: { select: { memberships: { where: { status: 'ACTIVE' } }, invitations: { where: { status: 'PENDING' } } } },
      memberships: { where: { role: 'ADMIN', status: 'ACTIVE' }, include: { user: { select: { id: true, name: true, email: true } } } },
      navSnapshots: { orderBy: { date: 'desc' }, take: 1 },
    },
  });
  res.json({
    data: rows.map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      status: p.status,
      members: p._count.memberships,
      pendingInvitations: p._count.invitations,
      managers: p.memberships.map((m) => m.user),
      contributionAmount: num(p.contributionAmount),
      value: p.navSnapshots[0] ? num(p.navSnapshots[0].totalValue) : 0,
      createdAt: p.createdAt.toISOString(),
    })),
  });
});

consoleRouter.get('/mail', requirePermission(PERMISSIONS.ROLES_MANAGE), async (_req, res) => {
  res.json({ data: { mode: mailMode(), host: env.SMTP_HOST || null, from: env.MAIL_FROM, outboxDir: mailMode() === 'outbox' ? env.MAIL_OUTBOX_DIR : null } });
});

consoleRouter.post('/mail/test', requirePermission(PERMISSIONS.ROLES_MANAGE), async (req, res) => {
  const { user } = auth(req);
  try {
    await verifyMail();
    const r = await sendMail(testEmail(user.email));
    res.json({ data: { ok: true, mode: r.mode, to: user.email, file: r.file ?? null } });
  } catch (err) {
    res.json({ data: { ok: false, mode: mailMode(), to: user.email, error: (err as Error).message } });
  }
});

consoleRouter.get('/audit', requirePermission(PERMISSIONS.AUDIT_VIEW), async (req, res) => {
  const q = z.object({ before: z.string().regex(/^\d+$/).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), action: z.string().max(60).optional() }).parse(req.query);
  const rows = await prisma.auditLog.findMany({
    where: { ...(q.before ? { id: { lt: BigInt(q.before) } } : {}), ...(q.action ? { action: { startsWith: q.action } } : {}) },
    orderBy: { id: 'desc' },
    take: q.limit + 1,
  });
  const page = rows.slice(0, q.limit);
  res.json({ data: page.map(serializeAudit), meta: { hasMore: rows.length > q.limit, nextBefore: rows.length > q.limit ? page[page.length - 1]!.id.toString() : null } });
});
