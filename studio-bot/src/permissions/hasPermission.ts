import type { Permission, SessionAccess } from './permission.types.ts'

export function hasPermission(
    session: SessionAccess,
    permission: Permission
): boolean {

    if (session.authorizationStatus !== 'active') {
        return false
    }

    if (session.role === 'primary') {
        return true
    }

    return session.permissions.includes(permission)
}