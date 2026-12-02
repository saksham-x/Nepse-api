import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { PlatformRole, Prisma, PrismaClient } from '@prisma/client';
import { AppError, ErrorCode } from '../../common/errors/app-error.js';
import { PERMISSION_CATALOG, SYSTEM_ROLE_DEFAULTS, SYSTEM_ROLES, type PermissionKey } from './permissions.js';

/** What `include` to use on a user so `accessOf` can read their role and permissions. */
export const roleInclude = { role: { include: { permissions: { include: { permission: { select: { key: true } } } } } } } as const;

export type UserWithRole = Prisma.UserGetPayload<{ include: typeof roleInclude }>;

export interface Access {
  role: { id: number; key: string; name: string } | null;
  /** Granted permission keys. For the admin role this is every built-in permission plus its grants. */
  permissions: Set<string>;
  isAdmin: boolean;
}

export function accessOf(user: UserWithRole): Access {
  const role = user.role;
  const isAdmin = role?.key === SYSTEM_ROLES.ADMIN;
  const permissions = new Set<string>(role?.permissions.map((rp) => rp.permission.key) ?? []);
  if (isAdmin) for (const p of PERMISSION_CATALOG) permissions.add(p.key);
  return { role: role ? { id: role.id, key: role.key, name: role.name } : null, permissions, isAdmin };
}

/** The admin role keeps platformRole in step, so the existing platform-admin area keeps working. */
export const platformRoleFor = (roleKey: string | null | undefined): PlatformRole => (roleKey === SYSTEM_ROLES.ADMIN ? 'PLATFORM_ADMIN' : 'USER');

export function can(req: Request, permission: PermissionKey | string): boolean {
  const access = req.auth?.access;
  if (!access) throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Please log in');
  return access.isAdmin || access.permissions.has(permission);
}

/** Route guard: the caller needs every listed permission (admins pass automatically). */
export function requirePermission(...permissions: (PermissionKey | string)[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const missing = permissions.find((p) => !can(req, p));
    if (missing) return next(new AppError(403, ErrorCode.FORBIDDEN, `You need the "${missing}" permission`, { permission: missing }));
    next();
  };
}

/**
 * Idempotently writes the built-in permissions and the three system roles.
 * A system role's permissions are set only when the role is first created, so
 * an admin's later edits survive re-running the seeder. The admin role is the
 * exception: it is always topped up to every permission.
 */
export async function syncRbac(db: PrismaClient | Prisma.TransactionClient): Promise<void> {
  for (const p of PERMISSION_CATALOG) {
    await db.permission.upsert({
      where: { key: p.key },
      create: { key: p.key, group: p.group, description: p.description, isSystem: true },
      update: { group: p.group, description: p.description, isSystem: true },
    });
  }
  const all = await db.permission.findMany({ select: { id: true, key: true } });
  const idOf = new Map(all.map((p) => [p.key, p.id]));

  for (const def of SYSTEM_ROLE_DEFAULTS) {
    const existing = await db.role.findUnique({ where: { key: def.key } });
    const role = existing
      ? await db.role.update({ where: { id: existing.id }, data: { isSystem: true } })
      : await db.role.create({ data: { key: def.key, name: def.name, description: def.description, isSystem: true } });
    const wanted = def.permissions === 'all' ? all.map((p) => p.id) : existing ? [] : def.permissions.map((k) => idOf.get(k)!).filter(Boolean);
    if (wanted.length > 0) {
      await db.rolePermission.createMany({ data: wanted.map((permissionId) => ({ roleId: role.id, permissionId })), skipDuplicates: true });
    }
  }
}
