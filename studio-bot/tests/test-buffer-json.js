import { BufferJSON } from '@whiskeysockets/baileys'

const original = {
    name: 'Patrick',
    secretBytes: Buffer.from('hello'),
}

const json = JSON.stringify(original, BufferJSON.replacer)

console.log('Original:', original)
console.log('As JSON:', json)

const restored = JSON.parse(json, BufferJSON.reviver)

console.log('Restored:', restored)
console.log('Restored text:', Buffer.from(restored.secretBytes).toString('utf8'))