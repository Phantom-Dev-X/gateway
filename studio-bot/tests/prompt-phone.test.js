import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { promptPhoneNumber } from '../src/cli/prompt.js'

async function prompt(answer) {
    const input = new PassThrough()
    const output = new PassThrough()
    const result = promptPhoneNumber(input, output)
    input.end(answer + '\n')
    return result
}
test('asks for the actual international phone number', async () => {
    assert.equal(await prompt(' 15551234567 '), '15551234567')
})
test('rejects missing and invalid numbers', async () => {
    for (const number of ['', '+15551234567', '01234', 'not-a-number']) {
        await assert.rejects(prompt(number), /valid international phone number/)
    }
})
