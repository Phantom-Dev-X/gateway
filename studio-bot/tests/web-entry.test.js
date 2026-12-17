import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'

const reservePort = () => new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)) })
    s.on('error', reject)
})

test('real web entry starts with DATABASE_URL only and reports an unreachable database without exposing it', { timeout: 15000 }, async () => {
    const port = await reservePort()
    const fakeUrl = 'postgresql://fakeuser:fakepass@127.0.0.1:1/fakedb'
    const child = spawn(process.execPath, ['web.js'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: fakeUrl, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', b => { out += b })
    child.stderr.on('data', b => { err += b })
    try {
        const key = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Web entry did not start')), 10000)
            child.on('exit', code => { clearTimeout(timer); reject(new Error(`Web entry exited ${code}`)) })
            child.stdout.on('data', () => {
                const match = /PAIRING SITE ACCESS KEY \(private; changes on restart\): ([A-Za-z0-9_-]+)/.exec(out)
                if (match) { clearTimeout(timer); resolve(match[1]) }
            })
        })
        const base = `http://127.0.0.1:${port}`
        assert.equal((await fetch(base + '/')).status, 200)
        assert.equal((await fetch(base + '/api/status')).status, 401)
        const response = await fetch(base + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pairing-key': key }, body: JSON.stringify({ phone: '15551234567' }) })
        assert.equal(response.status, 503)
        assert.ok(!(await response.text()).includes(fakeUrl))
        assert.ok(!err.includes(fakeUrl))
    } finally {
        if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)) }
    }
})

test('real web entry starts with unencoded special characters in DATABASE_URL password', { timeout: 15000 }, async () => {
    const port = await reservePort()
    const fakeUrl = 'postgresql://fakeuser:fake#p@ssword@127.0.0.1:1/fakedb'
    const child = spawn(process.execPath, ['web.js'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: fakeUrl, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', b => { out += b })
    child.stderr.on('data', b => { err += b })
    try {
        const key = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Web entry did not start')), 10000)
            child.on('exit', code => { clearTimeout(timer); reject(new Error(`Web entry exited ${code}`)) })
            child.stdout.on('data', () => {
                const match = /PAIRING SITE ACCESS KEY \(private; changes on restart\): ([A-Za-z0-9_-]+)/.exec(out)
                if (match) { clearTimeout(timer); resolve(match[1]) }
            })
        })
        const base = `http://127.0.0.1:${port}`
        assert.equal((await fetch(base + '/')).status, 200)
        assert.equal((await fetch(base + '/api/status')).status, 401)
        const response = await fetch(base + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pairing-key': key }, body: JSON.stringify({ phone: '15551234567' }) })
        assert.equal(response.status, 503)
        assert.ok(!(await response.text()).includes('fake#p@ssword'))
        assert.ok(!err.includes('fake#p@ssword'))
    } finally {
        if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)) }
    }
})
