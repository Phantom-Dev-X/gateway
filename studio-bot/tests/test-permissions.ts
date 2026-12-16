import { hasPermission } from '../src/permissions/hasPermission.ts'
import { starterPermissions, advancedPermissions } from '../src/permissions/permission.presets.ts'
import type { SessionAccess } from '../src/permissions/permission.types.ts'

const primary: SessionAccess = {
    role: 'primary',
    authorizationStatus: 'active',
    permissions: []
}

const employee: SessionAccess = {
    role: 'secondary',
    authorizationStatus: 'active',
    permissions: [...starterPermissions]
}

console.log('Primary can delete:', hasPermission(primary, 'products.delete'))

console.log('Employee can read:', hasPermission(employee, 'products.read'))

console.log('Employee can update:', hasPermission(employee, 'products.update'))

// Upgrade employee permissions
employee.permissions = [...advancedPermissions]

console.log('Employee can now update:', hasPermission(employee, 'products.update'))

// Revoke employee access
employee.authorizationStatus = 'revoked'

console.log('Revoked employee can read:', hasPermission(employee, 'products.read'))