import { pool } from '../src/database/db.js'

try {
    const result = await pool.query('SELECT 1 AS number')

    console.log('Database connected successfully! 🎉')
    console.log('Test result:', result.rows[0])
} catch (error) {
    console.error('Database connection failed.')
    console.error('Error code:', error.code ?? 'unknown')
    console.error('Error message:', error.message)
} finally {
    // Close the connections when this test is done.
    await pool.end()
}