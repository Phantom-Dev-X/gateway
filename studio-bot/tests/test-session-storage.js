import { randomUUID } from 'node:crypto'
import { pool } from '../src/database/db.js'
import { encrypt, decrypt } from '../src/sessions/encryption.js'

const sessionId = randomUUID()
const original = 'This is a test session'
let client

try {
    // Borrow one connection from our pool.
    client = await pool.connect()

    // Start a temporary group of database operations.
    await client.query('BEGIN')

    // Encrypt our sample text.
    const encrypted = encrypt(original)

    // Save the encrypted object, not the original text.
    await client.query(
        `INSERT INTO bot_private.auth_entries
      (session_id, entry_type, entry_id, encrypted_payload)
     VALUES ($1, $2, $3, $4)`,
        [sessionId, 'test', 'example', JSON.stringify(encrypted)],
    )

    // Read it back.
    const result = await client.query(
        `SELECT encrypted_payload
     FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
        [sessionId, 'test', 'example'],
    )

    const restored = decrypt(result.rows[0].encrypted_payload)

    console.log('Encrypted data saved and read back! 🎉')
    console.log('Decrypted:', restored)
    console.log('Matches:', restored === original)
} catch (error) {
    console.error('Storage test failed.')
    console.error('Error code:', error.code ?? 'unknown')
    console.error('Error message:', error.message)
    process.exitCode = 1
} finally {
    if (client) {
        // Undo the test insert so we leave no test row behind.
        await client.query('ROLLBACK')
        client.release()
    }

    await pool.end()
}