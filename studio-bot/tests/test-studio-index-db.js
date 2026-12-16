import { pool } from '../src/database/studio-index-pg.ts'
import { findProductsBySeller } from '../src/modules/products/product.repository.ts'
import { formatProductList } from '../src/modules/products/product.formatter.ts'

try {
    const sellerId = process.env.TEST_SELLER_ID

    if (!sellerId) {
        throw new Error('TEST_SELLER_ID is missing')
    }

    const products = await findProductsBySeller(sellerId)

    const message = formatProductList(products)

    console.log(message)
} catch (error) {
    console.error('Failed to retrieve products:', error.message)
    process.exitCode = 1
} finally {
    await pool.end()
}