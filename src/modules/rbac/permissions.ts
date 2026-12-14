export const PERMISSIONS = {
  DASHBOARD_VIEW: 'dashboard.view',
  USERS_VIEW: 'users.view',
  USERS_CREATE: 'users.create',
  USERS_APPROVE: 'users.approve',
  USERS_UPDATE: 'users.update',
  USERS_DELETE: 'users.delete',
  ROLES_VIEW: 'roles.view',
  ROLES_MANAGE: 'roles.manage',
  GROUPS_CREATE: 'groups.create',
  GROUPS_VIEW_ALL: 'groups.view_all',
  GROUPS_ASSIGN_ROLES: 'groups.assign_roles',
  GROUPS_ADD_MEMBERS: 'groups.add_members',
  AUDIT_VIEW: 'audit.view',
} as const;

export type PermissionKey = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const PERMISSION_CATALOG: { key: PermissionKey; group: string; description: string }[] = [
  { key: PERMISSIONS.DASHBOARD_VIEW, group: 'Dashboard', description: 'See the admin dashboard and platform-wide numbers' },
  { key: PERMISSIONS.USERS_VIEW, group: 'Users', description: 'List users and see their details' },
  { key: PERMISSIONS.USERS_CREATE, group: 'Users', description: 'Create user accounts directly, with a password' },
  { key: PERMISSIONS.USERS_APPROVE, group: 'Users', description: 'Approve or reject new sign-ups' },
  { key: PERMISSIONS.USERS_UPDATE, group: 'Users', description: "Change a user's role, details or password, or suspend them" },
  { key: PERMISSIONS.USERS_DELETE, group: 'Users', description: 'Delete user accounts' },
  { key: PERMISSIONS.ROLES_VIEW, group: 'Roles & permissions', description: 'See roles and which permissions they have' },
  { key: PERMISSIONS.ROLES_MANAGE, group: 'Roles & permissions', description: 'Create, edit and delete roles and permissions' },
  { key: PERMISSIONS.GROUPS_CREATE, group: 'Groups', description: 'Create investment groups and invite people into them' },
  { key: PERMISSIONS.GROUPS_VIEW_ALL, group: 'Groups', description: 'See every group on the platform, not only your own' },
  { key: PERMISSIONS.GROUPS_ASSIGN_ROLES, group: 'Groups', description: "Set people's role inside a group (co-manager, leader). Without it, invites are as investor only" },
  { key: PERMISSIONS.GROUPS_ADD_MEMBERS, group: 'Groups', description: "Add users to any group straight away. Without it, a manager's new members wait for an admin to approve them" },
  { key: PERMISSIONS.AUDIT_VIEW, group: 'Audit', description: 'Read the platform-wide audit log' },
];

export const SYSTEM_ROLES = {
  ADMIN: 'admin',
  MANAGER: 'manager',
  USER: 'user',
} as const;

export const SYSTEM_ROLE_DEFAULTS: { key: string; name: string; description: string; permissions: PermissionKey[] | 'all' }[] = [
  { key: SYSTEM_ROLES.ADMIN, name: 'Admin', description: 'Full access to everything, including roles and permissions', permissions: 'all' },
  { key: SYSTEM_ROLES.MANAGER, name: 'Manager', description: 'Creates groups and invites people to put money in', permissions: [PERMISSIONS.GROUPS_CREATE] },
  { key: SYSTEM_ROLES.USER, name: 'User', description: 'Invests through the groups they are invited to', permissions: [] },
];

export const DEFAULT_ROLE_KEY = SYSTEM_ROLES.USER;
