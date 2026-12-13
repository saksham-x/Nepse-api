import { parseArgs } from 'node:util';
import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import { hashPassword } from '../modules/auth/password.js';
import { SYSTEM_ROLES } from '../modules/rbac/permissions.js';
import { syncRbac } from '../modules/rbac/rbac.js';

const ADMIN_EMAIL = (process.env.SEED_ADMIN_EMAIL || 'sakshampokharel1@gmail.com').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD || 'Forgot911!';
const ADMIN_NAME = process.env.SEED_ADMIN_NAME || 'Saksham Pokharel';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'reset-password': { type: 'boolean', default: false } } });
  if (ADMIN_PASSWORD.length < 8) throw new Error('SEED_ADMIN_PASSWORD must be at least 8 characters');

  await syncRbac(prisma);
  const roles = await prisma.role.findMany({ where: { key: { in: [SYSTEM_ROLES.ADMIN, SYSTEM_ROLES.USER] } } });
  const adminRole = roles.find((r) => r.key === SYSTEM_ROLES.ADMIN)!;
  const userRole = roles.find((r) => r.key === SYSTEM_ROLES.USER)!;
  logger.info('roles and permissions synced');

  const promoted = await prisma.user.updateMany({ where: { roleId: null, platformRole: 'PLATFORM_ADMIN' }, data: { roleId: adminRole.id } });
  const defaulted = await prisma.user.updateMany({ where: { roleId: null, status: { in: ['ACTIVE', 'SUSPENDED'] } }, data: { roleId: userRole.id } });
  if (promoted.count || defaulted.count) logger.info({ admins: promoted.count, users: defaulted.count }, 'gave existing accounts a role');

  const existing = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL } });
  const base = { status: 'ACTIVE' as const, platformRole: 'PLATFORM_ADMIN' as const, roleId: adminRole.id, approvedAt: existing?.approvedAt ?? new Date(), rejectionReason: null };
  if (!existing) {
    const user = await prisma.user.create({ data: { ...base, email: ADMIN_EMAIL, name: ADMIN_NAME, passwordHash: await hashPassword(ADMIN_PASSWORD) } });
    await prisma.auditLog.create({ data: { action: 'user.seed_admin', entityType: 'user', entityId: String(user.id), summary: `Seeded admin account ${ADMIN_EMAIL}` } });
    logger.info({ email: ADMIN_EMAIL }, 'admin account created');
  } else {
    const reset = values['reset-password'];
    await prisma.user.update({ where: { id: existing.id }, data: { ...base, ...(reset ? { passwordHash: await hashPassword(ADMIN_PASSWORD) } : {}) } });
    await prisma.auditLog.create({
      data: { action: 'user.seed_admin', entityType: 'user', entityId: String(existing.id), summary: `Seeder made ${ADMIN_EMAIL} an active admin${reset ? ' and reset the password' : ''}` },
    });
    logger.info({ email: ADMIN_EMAIL, passwordReset: reset }, reset ? 'admin account updated, password reset' : 'admin account already existed: made it an active admin (password unchanged; pass --reset-password to reset it)');
  }
}

try {
  await main();
} catch (err) {
  logger.error({ err }, 'seed-admin failed');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
