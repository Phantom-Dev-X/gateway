import { encrypt, decrypt } from '../src/sessions/encryption.js'

const original = 'Hello from studio-bot!'

const encrypted = encrypt(original)
const decrypted = decrypt(encrypted)

console.log('Original:', original)
console.log('Encrypted:', encrypted)
console.log('Decrypted:', decrypted)
console.log('Matches:', original === decrypted)