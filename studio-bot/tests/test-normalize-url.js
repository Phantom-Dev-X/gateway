import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizePostgresUrl } from '../src/database/normalizeUrl.js'

test('normalizePostgresUrl encodes special characters in passwords and usernames', () => {
    // Unencoded hash in password
    const withHash = 'postgresql://myuser:secret#pass@db.example.com:5432/mydb'
    const normHash = normalizePostgresUrl(withHash)
    assert.equal(normHash, 'postgresql://myuser:secret%23pass@db.example.com:5432/mydb')
    const u1 = new URL(normHash)
    assert.equal(u1.username, 'myuser')
    assert.equal(decodeURIComponent(u1.password), 'secret#pass')
    assert.equal(u1.host, 'db.example.com:5432')
    assert.equal(u1.pathname, '/mydb')

    // Already encoded hash in password
    const alreadyEncoded = 'postgresql://myuser:secret%23pass@db.example.com:5432/mydb'
    assert.equal(normalizePostgresUrl(alreadyEncoded), alreadyEncoded)

    // Password with @ and #
    const complex = 'postgres://user:p@ss#word@host:5432/db?sslmode=require'
    const normComplex = normalizePostgresUrl(complex)
    assert.equal(normComplex, 'postgres://user:p%40ss%23word@host:5432/db?sslmode=require')
    const u2 = new URL(normComplex)
    assert.equal(u2.username, 'user')
    assert.equal(decodeURIComponent(u2.password), 'p@ss#word')
    assert.equal(u2.host, 'host:5432')
    assert.equal(u2.search, '?sslmode=require')

    // No password
    const noPass = 'postgresql://admin@host:5432/db'
    assert.equal(normalizePostgresUrl(noPass), 'postgresql://admin@host:5432/db')

    // No credentials
    const noCreds = 'postgresql://host:5432/db'
    assert.equal(normalizePostgresUrl(noCreds), 'postgresql://host:5432/db')

    // Unix domain socket path
    const socket = '/var/run/postgresql/.s.PGSQL.5432'
    assert.equal(normalizePostgresUrl(socket), socket)
})
