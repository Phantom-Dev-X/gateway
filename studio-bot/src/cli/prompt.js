import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'

export async function promptPhoneNumber(input = stdin, output = stdout) {
    const rl = createInterface({ input, output })
    try {
        const answer = await rl.question('WhatsApp phone number (international format, digits only): ')
        const phoneNumber = answer.trim()
        if (!/^[1-9][0-9]{7,14}$/.test(phoneNumber)) {
            throw new Error('Enter a valid international phone number using digits only')
        }
        return phoneNumber
    } finally {
        rl.close()
    }
}
