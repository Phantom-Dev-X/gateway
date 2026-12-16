import type { ProductSummary } from './product.types.ts'

export function formatProductList(products: ProductSummary[]): string {

    if (products.length === 0) {
        return 'You have no products yet.'
    }

    const productList = products.map((product, index) => {
        const price = Number(product.price).toLocaleString('en-NG')

        return [
            `*${index + 1}. ${product.name}*`,
            `Price: ₦${price}`,
            `Status: ${product.status}`,
        ].join('\n')
    })

    return [
        '*YOUR PRODUCTS*',
        `Showing ${products.length} product(s)`,
        '',
        productList.join('\n\n'),
    ].join('\n')
}