export type SessionRole = 'primary' | 'secondary'

export type Permission =
    | 'products.read'
    | 'products.create'
    | 'products.update'
    | 'products.delete'
    | 'orders.read'
    | 'orders.update'
    | 'customers.read'
    | 'analytics.read'

export interface SessionAccess {
    role: SessionRole
    permissions: Permission[]
    authorizationStatus: 'pending' | 'active' | 'revoked'
}