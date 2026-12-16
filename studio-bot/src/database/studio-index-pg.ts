import pg from 'pg'
import { readFileSync } from 'node:fs'

const { Pool } = pg

if (!process.env.STUDIO_INDEX_DATABASE_URL) {
    throw new Error('STUDIO_INDEX_DATABASE_URL is missing from your .env file')
}

// Read the certificate downloaded from Supabase.
const databaseCertificate = readFileSync(
    new URL('../../certs/prod-ca-2021.crt', import.meta.url),
    'utf8',
)

export const pool = new Pool({
    connectionString: process.env.STUDIO_INDEX_DATABASE_URL,
    max: 5,

    ssl: {
        ca: databaseCertificate,
        rejectUnauthorized: true,
    },
})