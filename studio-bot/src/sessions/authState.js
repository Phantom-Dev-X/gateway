import { BufferJSON } from '@whiskeysockets/baileys'
import { initAuthCreds } from '@whiskeysockets/baileys'
import { pool } from '../database/db.js'
import { encrypt, decrypt } from './encryption.js'
import { proto } from '@whiskeysockets/baileys'

function serialize(value) {
    return JSON.stringify(value, BufferJSON.replacer)
}

function deserialize(text) {
    return JSON.parse(text, BufferJSON.reviver)
}



export async function loadCreds(sessionId) {
    const result = await pool.query(
        `SELECT encrypted_payload
     FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
        [sessionId, 'creds', 'main'],
    )

    if (result.rows.length === 0) {
        return initAuthCreds()
    }

    const encrypted = result.rows[0].encrypted_payload
    const json = decrypt(encrypted)

    return deserialize(json)
}


export async function saveCreds(sessionId, creds) {
    const json = serialize(creds)
    const encrypted = encrypt(json)

    await pool.query(
        `INSERT INTO bot_private.auth_entries
      (session_id, entry_type, entry_id, encrypted_payload)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (session_id, entry_type, entry_id)
     DO UPDATE SET
       encrypted_payload = EXCLUDED.encrypted_payload,
       updated_at = NOW()`,
        [sessionId, 'creds', 'main', JSON.stringify(encrypted)],
    )
}

export async function loadKey(sessionId, type, id) {
    const result = await pool.query(
        `SELECT encrypted_payload
     FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
        [sessionId, `key:${type}`, id],
    )

    if (result.rows.length === 0) {
        return undefined
    }

    const encrypted = result.rows[0].encrypted_payload
    const json = decrypt(encrypted)

    return deserialize(json)
}



export async function getKeys(sessionId, type, ids) {
    const keys = {}

    for (const id of ids) {
        let value = await loadKey(sessionId, type, id)

        if (value === undefined) {
            continue
        }

        if (type === 'app-state-sync-key') {
            value = proto.Message.AppStateSyncKeyData.fromObject(value)
        }

        keys[id] = value
    }

    return keys
}


export async function writeKey(client, sessionId, type, id, value) {
    if (value === null) {
        await client.query(
            `DELETE FROM bot_private.auth_entries
       WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
            [sessionId, `key:${type}`, id],
        )

        return
    }

    const json = serialize(value)
    const encrypted = encrypt(json)

    await client.query(
        `INSERT INTO bot_private.auth_entries
      (session_id, entry_type, entry_id, encrypted_payload)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (session_id, entry_type, entry_id)
     DO UPDATE SET
       encrypted_payload = EXCLUDED.encrypted_payload,
       updated_at = NOW()`,
        [sessionId, `key:${type}`, id, JSON.stringify(encrypted)],
    )
}



export async function setKeys(sessionId, data) {
    const client = await pool.connect()
    let discardClient = false

    try {
        await client.query('BEGIN')

        for (const [type, bucket] of Object.entries(data)) {
            if (!bucket) {
                continue
            }

            for (const [id, value] of Object.entries(bucket)) {
                if (value === undefined) {
                    throw new Error('Cannot store an undefined key value')
                }

                await writeKey(client, sessionId, type, id, value)
            }
        }

        await client.query('COMMIT')
    } catch (error) {
        try {
            await client.query('ROLLBACK')
        } catch {
            // The connection may no longer be safe to reuse.
            discardClient = true
        }

        throw error
    } finally {
        // Destroy the connection if rollback failed; otherwise reuse it.
        client.release(discardClient)
    }
}





export async function createPostgresAuthState(sessionId) {
    const creds = await loadCreds(sessionId)
    async function* listKeyIds(sessionId, type) {
        const result = await pool.query(
            `SELECT entry_id
     FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2`,
            [sessionId, `key:${type}`],
        )

        for (const row of result.rows) {
            yield row.entry_id
        }
    }
    async function* listKeys(sessionId, type) {
        const result = await pool.query(
            `SELECT entry_id, encrypted_payload
     FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2`,
            [sessionId, `key:${type}`],
        )

        for (const row of result.rows) {
            const json = decrypt(row.encrypted_payload)
            let value = deserialize(json)

            if (type === 'app-state-sync-key') {
                value = proto.Message.AppStateSyncKeyData.fromObject(value)
            }

            yield [row.entry_id, value]
        }
    }
    return {
        state: {
            creds,

            keys: {
                get: (type, ids) => getKeys(sessionId, type, ids),

                set: (data) => setKeys(sessionId, data),

                clear: () => clearKeys(sessionId),

                listIds: (type) => listKeyIds(sessionId, type),

                list: (type) => listKeys(sessionId, type),
            },
        },

        saveCreds: () => saveCreds(sessionId, creds),
    }
}

async function clearKeys(sessionId) {
    await pool.query(
        `DELETE FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type LIKE 'key:%'`,
        [sessionId],
    )
}