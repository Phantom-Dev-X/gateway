import { pool } from '../../database/studio-index-pg.ts'
import type { ProductSummary } from './product.types.ts'
//import { formatProductList } from './product.formatter.ts'

export async function findProductsBySeller(sellerId: string): Promise<ProductSummary[]> {

    const result = await pool.query<ProductSummary>(
        `
        SELECT id, name, price, status
        FROM public.products
        WHERE seller_id = $1
        ORDER BY created_at DESC
        LIMIT 20
        `,
        [sellerId]
    )
    // console.log(formatProductList(result.rows))
    return result.rows
}

//findProductsBySeller('0f9c2900-a0d1-4c92-afd7-379819a1c2ce')