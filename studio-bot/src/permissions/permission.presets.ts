import type { Permission } from './permission.types.ts'

export const starterPermissions: Permission[] = [
    'products.read',
    'orders.read',
    'customers.read',
    'analytics.read',
]

export const advancedPermissions: Permission[] = [
    ...starterPermissions,
    'products.create',
    'products.update',
    'orders.update',
]