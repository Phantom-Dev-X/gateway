import { randomUUID } from 'node:crypto'
import { pool } from '../src/database/db.js'
import {
    prepareSession,
    getSession,
    removeSession,
} from '../src/sessions/sessionManager.js'

const sessionId = randomUUID()

try {
    const session = await prepareSession(sessionId)

    console.log('Session status:', session.status)
    console.log('Found in Map:', getSession(sessionId) === session)

    try {
        await prepareSession(sessionId)
    } catch (error) {
        console.log('Duplicate rejected:', error.message)
    }

    console.log('Original still in Map:', getSession(sessionId) === session)
} catch (error) {
    console.error('Session test failed:', error.message)
    process.exitCode = 1
} finally {
    removeSession(sessionId)
    await pool.end()
}