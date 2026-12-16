import {
    createCipheriv,
    createDecipheriv,
    randomBytes,
} from 'node:crypto'

const keyText = process.env.SESSION_ENCRYPTION_KEY

if (!keyText) {
    throw new Error('SESSION_ENCRYPTION_KEY is missing from .env')
}

// Convert the Base64 text back into the original bytes.
const key = Buffer.from(keyText, 'base64')

if (key.length !== 32) {
    throw new Error('SESSION_ENCRYPTION_KEY must decode to 32 bytes')
}

export function encrypt(text) {
    // A fresh random IV is needed for each encryption.
    const iv = randomBytes(12)

    const cipher = createCipheriv('aes-256-gcm', key, iv)

    const encrypted = Buffer.concat([
        cipher.update(text, 'utf8'),
        cipher.final(),
    ])

    const tag = cipher.getAuthTag()

    return {
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: encrypted.toString('base64'),
    }
}

export function decrypt(encryptedData) {
    const iv = Buffer.from(encryptedData.iv, 'base64')
    const tag = Buffer.from(encryptedData.tag, 'base64')
    const data = Buffer.from(encryptedData.data, 'base64')

    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)

    const decrypted = Buffer.concat([
        decipher.update(data),
        decipher.final(),
    ])

    return decrypted.toString('utf8')
}