import { randomUUID } from 'node:crypto'
import { pool } from '../src/database/db.js'
import {
    createPostgresAuthState,
    getKeys,
    setKeys,
} from '../src/sessions/authState.js'


async function createUnusedSessionId() {
    while (true) {
        const id = randomUUID()

        const result = await pool.query(
            `SELECT 1
       FROM bot_private.auth_entries
       WHERE session_id = $1
       LIMIT 1`,
            [id],
        )

        if (result.rows.length === 0) {
            return id
        }
    }
}
let sessionId;
const type = 'test-key'

try {
    // Save two sample keys.
    sessionId = await createUnusedSessionId()
    await setKeys(sessionId, {
        [type]: {
            first: 'hello',
            second: 'world',
        },
    })

    const saved = await getKeys(sessionId, type, ['first', 'second'])
    console.log('After saving:', saved)


    const auth = await createPostgresAuthState(sessionId)

    console.log('Key IDs:')

    for await (const id of auth.state.keys.listIds(type)) {
        console.log(id)
    }

    console.log('Keys and values:')

    for await (const entry of auth.state.keys.list(type)) {
        console.log(entry)
    }

    // Delete just the first key.
    await setKeys(sessionId, {
        [type]: {
            first: null,
        },
    })

    const afterDelete = await getKeys(sessionId, type, ['first', 'second'])
    console.log('After deleting first:', afterDelete)
    await auth.state.keys.clear()

    const afterClear = await getKeys(sessionId, type, ['first', 'second'])

    console.log('After clearing keys:', afterClear)
} catch (error) {
    console.error('Key test failed:', error.message)
    process.exitCode = 1
} finally {
    try {
        if (sessionId) {
            await pool.query(
                `DELETE FROM bot_private.auth_entries
         WHERE session_id = $1
           AND entry_type = $2
           AND entry_id = ANY($3::text[])`,
                [sessionId, `key:${type}`, ['first', 'second']],
            )
        }
    } finally {
        await pool.end()
    }
}
