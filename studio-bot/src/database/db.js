import pg from 'pg'
import { readFileSync } from 'node:fs'
import { rootCertificates } from 'node:tls'
import { normalizePostgresUrl } from './normalizeUrl.js'

const { Pool } = pg

if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing from your .env file')
}

// Read the certificate downloaded from Supabase.
const databaseCertificate = readFileSync(
    new URL('../../certs/prod-ca-2021.crt', import.meta.url),
    'utf8',
)

// The web deployment supports public-CA PostgreSQL providers as well as the
// bundled Supabase CA. Never allow URL SSL flags to disable verification.
let connectionString = normalizePostgresUrl(process.env.DATABASE_URL)
const webMode = process.env.STUDIO_BOT_WEB_MODE === 'true'
if (webMode) {
    const url = new URL(connectionString)
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('DATABASE_URL must be a PostgreSQL URL')
    for (const key of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat']) url.searchParams.delete(key)
    connectionString = url.toString()
}

export const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,

    ssl: {
        ca: webMode ? [...rootCertificates, databaseCertificate] : databaseCertificate,
        rejectUnauthorized: true,
    },
})