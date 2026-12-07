export type AdminRole = "superadmin" | "support" | "finance";

/** What each role may do. superadmin may do everything. */
export const PERMISSIONS = {
  "firms:read": ["superadmin", "support", "finance"],
  "firms:write": ["superadmin", "support"],
  "licenses:write": ["superadmin", "support"],
  "notifications:write": ["superadmin", "support"],
  "plans:write": ["superadmin", "finance"],
  "billing:write": ["superadmin", "finance"],
  "payments:read": ["superadmin", "finance"],
  "releases:write": ["superadmin"],
  "audit:read": ["superadmin"],
} as const satisfies Record<string, readonly AdminRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: AdminRole, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly AdminRole[]).includes(role);
}
