import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaReplyTracker, META_AI_JID, metaReplyText } from '../src/kairo/metaReplies.js'

const raw = (id, edit, prompt = 'PROMPT', editTargetId = '') => ({
    tag: 'message', attrs: { id, from: META_AI_JID },
    content: [
        { tag: 'bot', attrs: { edit, edit_target_id: editTargetId } },
        { tag: 'meta', attrs: { target_id: prompt } },
        { tag: 'enc', attrs: { type: 'msmsg' } },
    ],
})
const msg = (id, text, edit = false) => ({ key: { id, fromMe: false, remoteJid: META_AI_JID }, message: edit
    ? { protocolMessage: { editedMessage: { extendedTextMessage: { text } } } }
    : { extendedTextMessage: { text } } })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('first, inner, last resolves once, only with successfully decoded last text', async () => {
    const tracker = new MetaReplyTracker()
    const result = tracker.begin('PROMPT')
    let resolved = 0
    result.then(() => { resolved++ })
    tracker.observeRaw(raw('FIRST', 'first'))
    tracker.observeMessage(msg('FIRST', '{"answer":'))
    tracker.observeRaw(raw('INNER', 'inner', 'PROMPT', 'FIRST'))
    tracker.observeRaw(raw('LAST', 'last', 'PROMPT', 'FIRST'))
    await tick()
    assert.equal(resolved, 0, 'raw last is not a decoded answer')
    tracker.observeMessage(msg('INNER', '{"answer":"hel"}', true))
    assert.equal(resolved, 0, 'inner must not be forwarded')
    tracker.observeMessage(msg('LAST', '{"answer":"hello"}', true))
    tracker.observeMessage(msg('LAST', '{"answer":"hello"}', true))
    assert.equal(await result, '{"answer":"hello"}')
    await tick()
    assert.equal(resolved, 1)
})

test('unrelated prompts, bots, roots and own echoes never complete the request', async () => {
    const tracker = new MetaReplyTracker()
    const result = tracker.begin('PROMPT')
    let done = false
    result.then(() => { done = true })
    tracker.observeRaw(raw('FIRST', 'first'))
    tracker.observeRaw(raw('OTHER', 'last', 'OLD_PROMPT', 'FIRST'))
    tracker.observeMessage(msg('OTHER', 'stale', true))
    tracker.observeRaw(raw('OTHER2', 'last', 'PROMPT', 'DIFFERENT_ROOT'))
    tracker.observeMessage(msg('OTHER2', 'wrong stream', true))
    const fake = raw('OTHER3', 'last', 'PROMPT', 'FIRST'); fake.attrs.from = '15550001111@s.whatsapp.net'
    tracker.observeRaw(fake); tracker.observeMessage(msg('OTHER3', 'wrong sender', true))
    tracker.observeRaw(raw('LAST', 'last', 'PROMPT', 'FIRST'))
    const own = msg('LAST', 'own message', true); own.key.fromMe = true
    tracker.observeMessage(own)
    const stranger = msg('LAST', 'different bot', true); stranger.key.remoteJid = '11111111111@bot'
    tracker.observeMessage(stranger)
    await tick(); assert.equal(done, false)
    tracker.observeMessage(msg('LAST', 'verified final', true))
    assert.equal(await result, 'verified final')
})

test('decrypted last may arrive before decoded first or inner', async () => {
    const tracker = new MetaReplyTracker()
    const result = tracker.begin('PROMPT')
    tracker.observeRaw(raw('FIRST', 'first'))
    tracker.observeRaw(raw('INNER', 'inner', 'PROMPT', 'FIRST'))
    tracker.observeRaw(raw('LAST', 'last', 'PROMPT', 'FIRST'))
    tracker.observeMessage(msg('LAST', 'final answer', true))
    tracker.observeMessage(msg('FIRST', 'old partial'))
    assert.equal(await result, 'final answer')
})

test('incomplete and unrecognised streams time out, cancellation rejects, no implicit retries', async () => {
    const tracker = new MetaReplyTracker({ timeoutMs: 15 })
    const timeout = tracker.begin('P1')
    const rejected = assert.rejects(timeout, /did not complete/)
    assert.throws(() => tracker.begin('P2'), /already pending/)
    tracker.observeRaw(raw('FIRST', 'first', 'P1'))
    tracker.observeMessage(msg('FIRST', 'partial'))
    tracker.observeRaw(raw('LAST', 'mystery', 'P1', 'FIRST'))
    tracker.observeMessage(msg('LAST', 'not final'))
    // Tracker timer is unref'd, so this test keeps the process alive until it fires.
    await new Promise(resolve => setTimeout(resolve, 30))
    await rejected
    const cancelled = tracker.begin('P2')
    const cancelledCheck = assert.rejects(cancelled, /cancelled/)
    tracker.cancel()
    await cancelledCheck
})

test('extracts text from supported wrappers without rewriting paths or adding links', () => {
    const text = '{"path":"package.json","command":"npm test"}'
    assert.equal(metaReplyText({ protocolMessage: { editedMessage: { conversation: text } } }), text)
    assert.equal(metaReplyText({ ephemeralMessage: { message: { conversation: text } } }), text)
    assert.equal(metaReplyText({ protocolMessage: {} }), undefined)
})
