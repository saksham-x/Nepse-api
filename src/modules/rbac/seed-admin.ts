import type { PrismaClient } from '@prisma/client';
import { hashPassword } from '../auth/password.js';
import { SYSTEM_ROLES } from './permissions.js';
import { syncRbac } from './rbac.js';

export interface SeedAdminOptions {
  email: string;
  password: string;
  name: string;
  /** Existing account: replace its password with `password`. */
  resetPassword?: boolean;
  /** Existing account: leave it exactly as it is (used on API startup). */
  createOnly?: boolean;
}

export type SeedAdminResult = 'created' | 'updated' | 'password_reset' | 'exists';

export async function seedAdmin(prisma: PrismaClient, opts: SeedAdminOptions): Promise<SeedAdminResult> {
  const email = opts.email.trim().toLowerCase();
  if (opts.password.length < 8) throw new Error('SEED_ADMIN_PASSWORD must be at least 8 characters');

  await syncRbac(prisma);
  const roles = await prisma.role.findMany({ where: { key: { in: [SYSTEM_ROLES.ADMIN, SYSTEM_ROLES.USER] } } });
  const adminRole = roles.find((r) => r.key === SYSTEM_ROLES.ADMIN)!;
  const userRole = roles.find((r) => r.key === SYSTEM_ROLES.USER)!;

  await prisma.user.updateMany({ where: { roleId: null, platformRole: 'PLATFORM_ADMIN' }, data: { roleId: adminRole.id } });
  await prisma.user.updateMany({ where: { roleId: null, status: { in: ['ACTIVE', 'SUSPENDED'] } }, data: { roleId: userRole.id } });

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing && opts.createOnly) return 'exists';

  const base = {
    status: 'ACTIVE' as const,
    platformRole: 'PLATFORM_ADMIN' as const,
    roleId: adminRole.id,
    approvedAt: existing?.approvedAt ?? new Date(),
    rejectionReason: null,
  };

  if (!existing) {
    const user = await prisma.user.create({ data: { ...base, email, name: opts.name, passwordHash: await hashPassword(opts.password) } });
    await prisma.auditLog.create({ data: { action: 'user.seed_admin', entityType: 'user', entityId: String(user.id), summary: `Seeded admin account ${email}` } });
    return 'created';
  }

  const reset = !!opts.resetPassword;
  await prisma.user.update({ where: { id: existing.id }, data: { ...base, ...(reset ? { passwordHash: await hashPassword(opts.password) } : {}) } });
  await prisma.auditLog.create({
    data: {
      action: 'user.seed_admin',
      entityType: 'user',
      entityId: String(existing.id),
      summary: `Seeder made ${email} an active admin${reset ? ' and reset the password' : ''}`,
    },
  });
  return reset ? 'password_reset' : 'updated';
}
