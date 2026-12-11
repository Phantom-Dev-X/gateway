// 0.16.27: second-opinion helpers, formatted notes and questions, per-step notes (pure parts; the
// webview DOM itself has no test harness).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

function load(entry, name) {
  const code = esbuild.buildSync({ entryPoints: [path.resolve(entry)], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/${name}.cjs`), module); m.filename = path.resolve(`tests/${name}.cjs`); m.paths = module.paths; m._compile(code, m.filename);
  return m.exports;
}
const review = load('src/agent/review.ts', 'review-ui-review-bundle');
const md = load('src/webview/core/markdown.ts', 'review-ui-markdown-bundle');
const notes = load('src/webview/chat/noteItems.ts', 'review-ui-notes-bundle');
const q = load('src/webview/chat/questionText.ts', 'review-ui-question-bundle');
const stepNotes = load('src/webview/chat/stepNotes.ts', 'review-ui-stepnotes-bundle');

test('review subject: SQL, command, file edit, new file', () => {
  const sql = review.reviewSubject('supabase_execute', '{"sql":"select 1"}', { title: 'Run SQL', detail: 'select 1' });
  assert.deepEqual([sql.kind, sql.title, sql.body], ['sql', 'Run SQL', 'select 1']);
  assert.equal(review.reviewSubject('run_command', '{"command":"npm test"}').body, 'npm test');
  const edit = review.reviewSubject('edit_file', JSON.stringify({ path: 'a.ts', target: 'old()', replacement: 'next()' }));
  assert.equal(edit.kind, 'file'); assert.match(edit.body, /old\(\)[\s\S]*next\(\)/);
  assert.match(review.reviewSubject('write_file', JSON.stringify({ path: 'b.ts', content: 'x' })).body, /Create or overwrite b\.ts/);
  assert.equal(review.reviewSubject('other_tool', 'not json').body, 'not json');
});

test('which changes are reviewed automatically', () => {
  const s = (sql) => review.reviewSubject('supabase_execute', '{}', { title: 't', detail: sql });
  assert.equal(review.isSensitive(s('insert into public.orders(total) values (1)')), false);
  assert.equal(review.isSensitive(s('create function f() returns int language sql security definer as $$ select 1 $$')), true);
  assert.equal(review.isSensitive(s('alter table public.seller_bank_accounts add column x int')), true);
  assert.equal(review.isSensitive(s('update public.wallets set balance = 0')), true, 'money');
  assert.equal(review.isSensitive(s('select 1'), ['deletes data']), true, 'any risk the gateway reported');
  const cmd = (c) => review.reviewSubject('run_command', JSON.stringify({ command: c }));
  assert.equal(review.isSensitive(cmd('npm test')), false);
  assert.equal(review.isSensitive(cmd('npx supabase db push')), true);
  assert.equal(review.isSensitive(cmd('rm -rf dist')), true);
  assert.equal(review.isSensitive(cmd('rm -fr dist')), true);
  assert.equal(review.isSensitive(cmd('npm publish --force')), true);
  assert.equal(review.isSensitive(cmd('git status')), false);
  assert.equal(review.isSensitive(cmd('npm run build -- --format esm')), false);
  const file = (p) => review.reviewSubject('write_file', JSON.stringify({ path: p, content: 'x' }));
  assert.equal(review.isSensitive(file('src/components/Button.tsx')), false);
  assert.equal(review.isSensitive(file('src/auth/session.ts')), true);
  assert.equal(review.isSensitive(file('supabase/migrations/001.sql')), true);
  assert.equal(review.isSensitive(file('.env.local')), true);
});

test('reviewer is another strong model', () => {
  assert.equal(review.reviewerModel('OPUS'), 'SONNET');
  assert.equal(review.reviewerModel('SONNET'), 'OPUS');
  assert.equal(review.reviewerModel('HAIKU'), 'OPUS');
  assert.equal(review.reviewerModel(undefined), 'OPUS');
});

test('review prompt carries the goal, notes, the earlier failure, the checklist and asks for JSON', () => {
  const msgs = review.reviewMessages(review.reviewSubject('supabase_execute', '{}', { title: 'Bank functions', detail: 'create function ...' }), { goal: 'secure bank accounts', notes: 'I will add RLS', earlierFailure: 'syntax error' });
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].content, /SECURITY DEFINER/); assert.match(msgs[0].content, /NULLS NOT DISTINCT/); assert.match(msgs[0].content, /ONLY this JSON/);
  assert.match(msgs[1].content, /secure bank accounts/); assert.match(msgs[1].content, /I will add RLS/); assert.match(msgs[1].content, /syntax error/); assert.match(msgs[1].content, /create function/);
  const long = review.reviewMessages(review.reviewSubject('run_command', JSON.stringify({ command: 'x'.repeat(30000) })), { goal: '' });
  assert.ok(long[1].content.length < 30000, 'long changes are clipped');
  assert.match(long[1].content, /\(not given\)/);
});

test('parsing the verdict: fenced JSON, text around it, odd severities, empty and broken answers', () => {
  const a = review.parseReview('Here:\n```json\n{"verdict":"issues","summary":"Two holes.","issues":[{"severity":"HIGH","problem":"p1","fix":"f1"},{"severity":"weird","issue":"p2","suggestion":"f2"},{"severity":"low","problem":""}]}\n```');
  assert.equal(a.verdict, 'issues'); assert.equal(a.summary, 'Two holes.');
  assert.deepEqual(a.issues, [{ severity: 'high', problem: 'p1', fix: 'f1' }, { severity: 'medium', problem: 'p2', fix: 'f2' }]);
  const ok = review.parseReview('{"verdict":"ok","issues":[]}');
  assert.equal(ok.verdict, 'ok'); assert.equal(ok.summary, 'No problems found.');
  assert.equal(review.parseReview('{"verdict":"ok","issues":[{"severity":"high","problem":"x","fix":"y"}]}').verdict, 'issues', 'issues win over a wrong verdict');
  const unclear = review.parseReview('I think it is fine but not sure');
  assert.equal(unclear.verdict, 'unclear'); assert.doesNotMatch(unclear.summary, /not sure/, 'raw notes are never shown as the verdict');
  assert.match(unclear.summary, /no result\. Nothing was decided for you/);
  // 0.16.30: notes first (with braces of their own), the JSON verdict at the end.
  const notes = 'We need to review the change: {it runs a script}. Potential issues: { upsert }...\n' + 'x'.repeat(20000) + '\nFinal: {"verdict":"issues","summary":"The script can overwrite images.","issues":[{"severity":"medium","problem":"upsert overwrites","fix":"check first"}]}';
  const late = review.parseReview(notes);
  assert.equal(late.verdict, 'issues'); assert.equal(late.summary, 'The script can overwrite images.');
  assert.equal(review.parseReview('<think>{"verdict":"ok"} hmm</think>{"verdict":"issues","issues":[{"problem":"p","fix":"f"}]}').issues[0].problem, 'p');
  assert.match(review.repairMessages('notes')[0].content, /Reply with ONLY this JSON/);
  assert.equal(review.parseReview('').summary, 'The reviewer gave no answer.');
  assert.equal(review.parseReview('{broken').verdict, 'unclear');
});

test('0.16.31: the reviewer thinks first (in <think>) and the JSON still comes last; the focus reaches it', () => {
  const msgs = review.reviewMessages(review.reviewSubject('run_command', '{"command":"npm run migrate"}'), { goal: 'move images', focus: 'does it drop the old column?' });
  assert.match(msgs[0].content, /First THINK it through inside <think>/);
  assert.match(msgs[0].content, /Never stop before the JSON/);
  assert.match(msgs[1].content, /look closely at: does it drop the old column\?/);
  assert.doesNotMatch(review.reviewMessages(review.reviewSubject('run_command', '{"command":"ls"}'), { goal: 'x' })[1].content, /look closely/);
});

test('0.16.31: reviewer thinking for the "Show thinking" button: native + <think> + notes, never the verdict', () => {
  const t = review.reviewThinking('native reasoning', 'notes before <think>inline thoughts</think> more notes\n```json\n{"verdict":"ok","issues":[]}\n```');
  assert.match(t, /native reasoning/); assert.match(t, /inline thoughts/); assert.match(t, /notes before/); assert.match(t, /more notes/);
  assert.doesNotMatch(t, /"verdict"/, 'the verdict is shown as the result, not as thinking');
  assert.equal(review.reviewThinking('', '{"verdict":"ok"}'), '');
  assert.match(review.reviewThinking('', '<think>ran out of room while thinking'), /ran out of room/, 'an unfinished <think> is kept');
  const huge = review.reviewThinking('a'.repeat(30000), 'b'.repeat(30000));
  assert.ok(huge.length < 41000); assert.match(huge, /characters left out/);
  assert.match(review.UNREADABLE, /Nothing was decided for you/);
});

test('0.16.31: Kairo asks for a second opinion with "second_opinion" (true, "true", "yes"); the focus is optional', () => {
  assert.deepEqual(review.secondOpinionOf('{"command":"x","second_opinion":true}'), { asked: true });
  assert.deepEqual(review.secondOpinionOf('{"second_opinion":"yes","second_opinion_focus":" RLS on bank rows "}'), { asked: true, focus: 'RLS on bank rows' });
  assert.deepEqual(review.secondOpinionOf('{"second_opinion":"TRUE"}'), { asked: true });
  assert.deepEqual(review.secondOpinionOf('{"second_opinion":false,"second_opinion_focus":"x"}'), { asked: false });
  assert.deepEqual(review.secondOpinionOf('{"command":"x"}'), { asked: false });
  assert.deepEqual(review.secondOpinionOf('not json'), { asked: false });
});

test('0.16.33: Build mode is button-only: no second_opinion switch on the tools; run_command has "verify"', () => {
  const defs = load('src/tools/definitions.ts', 'review-ui-defs-bundle');
  for (const name of ['run_command', 'edit_file', 'write_file']) {
    const t = defs.TOOL_DEFS.find((d) => d.function.name === name).function;
    assert.ok(!t.parameters.properties.second_opinion, name);
    assert.ok(!t.parameters.properties.second_opinion_focus, name);
    assert.doesNotMatch(t.description, /second_opinion/, name);
  }
  const run = defs.TOOL_DEFS.find((d) => d.function.name === 'run_command').function;
  assert.equal(run.parameters.properties.verify.type, 'boolean');
  assert.match(run.parameters.properties.verify.description, /\.kairo\/verify\.txt/);
  assert.deepEqual(run.parameters.required, ['command']);
  assert.equal(defs.normalizeToolArgs('run_command', { command: 'x', verify: 'true' }).args.verify, true, 'a "true" string becomes true');
});

test('0.16.33: plan subjects and plan feedback for the reviewer', () => {
  const d = review.draftPlanSubject({ title: 'Tags', overview: 'Save tags', risks: ['imports'], steps: [{ title: 'Edit service', detail: 'add business_tags' }] });
  assert.equal(d.kind, 'plan'); assert.match(d.body, /1\. Edit service\n   add business_tags/); assert.match(d.body, /Risks noted: imports/);
  const p = review.proposalSubject({ summary: 'Fix tags', steps: ['a', 'b'], files: ['src/x.ts'], verification: 'npm run build' });
  assert.match(p.body, /Files: src\/x\.ts/); assert.match(p.body, /Verify: npm run build/);
  const msgs = review.reviewMessages(p, { goal: 'fix tags' });
  assert.match(msgs[0].content, /SECOND OPINION on a plan/); assert.match(msgs[0].content, /changed export breaks the files that import it/);
  assert.match(msgs[1].content, /The plan \(plan\): Fix tags/);
  const fb = review.reviewFeedback([{ severity: 'high', problem: 'p', fix: 'f' }], '', 'plan');
  assert.match(fb, /^A second reviewer checked this plan/); assert.match(fb, /valid, invalid, or unverified/); assert.doesNotMatch(fb, /Fix ALL/);
  assert.match(review.reviewFeedback([{ severity: 'low', problem: 'p' }]), /valid, invalid, or unverified/, 'change feedback is also checked');
});
test('feedback for Kairo lists every issue with its fix', () => {
  const t = review.reviewFeedback([{ severity: 'high', problem: 'A', fix: 'B' }, { severity: 'low', problem: 'C', fix: '' }]);
  assert.match(t, /1\. \[high\] A Suggested fix: B/); assert.match(t, /2\. \[low\] C/); assert.match(t, /valid, invalid, or unverified/);
  assert.match(review.reviewFeedback([], 'unsure'), /unsure/);
});

test('notes lines: bold, code, headings and list markers render instead of raw symbols; HTML stays text', () => {
  assert.equal(md.renderInline('**Plan:** use `edit_file`'), '<strong>Plan:</strong> use <code>edit_file</code>');
  assert.equal(md.renderInline('## Checking the schema'), '<strong>Checking the schema</strong>');
  assert.equal(md.renderInline('- first step'), 'first step');
  assert.equal(md.renderInline('* also this'), 'also this');
  assert.equal(md.renderInline('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.match(md.renderInline('see src/app.ts:12'), /class="fileref" data-file="src\/app.ts" data-line="12"/);
  assert.equal(md.renderInline('seller_bank_accounts and SELECT * FROM t WHERE a * b'), 'seller_bank_accounts and SELECT * FROM t WHERE a * b');
});

test('a notes line repeated word for word is shown once; short lines and code are kept', () => {
  const segs = [notes.parseNoteItems('Now let me check the **schema** file.\nok\n```sql\nselect 1\n```'), notes.parseNoteItems('Now let me check the schema file.\nok\nSomething new here.\n```sql\nselect 1\n```')];
  const out = notes.dedupeNoteItems(segs);
  assert.equal(out[0].filter((i) => i.kind === 'line').length, 2);
  assert.deepEqual(out[1].filter((i) => i.kind === 'line').map((i) => i.text), ['ok', 'Something new here.']);
  assert.equal(out[1].filter((i) => i.kind === 'code').length, 1);
});

test('long questions: context and the question are split so the question stays visible', () => {
  const short = 'Which table should I use?';
  assert.deepEqual(q.splitQuestion(short), { context: '', ask: short });
  const ctx = 'I looked at your schema. '.repeat(15);
  const long = `${ctx}\n\n\`\`\`sql\nselect *\n\nfrom sellers\n\`\`\`\n\nShould the first bank account become primary automatically?`;
  const r = q.splitQuestion(long);
  assert.equal(r.ask, 'Should the first bank account become primary automatically?');
  assert.match(r.context, /from sellers\n```$/, 'a code block with blank lines stays whole');
  const after = q.splitQuestion(`${ctx}\n\nWhich option do you want?\n\nOption A is faster.`);
  assert.equal(after.ask, 'Which option do you want?\n\nOption A is faster.', 'a short line after the question stays with it');
  const noMark = q.splitQuestion(`${ctx}\n\nPick one of the options below.`);
  assert.equal(noMark.ask, 'Pick one of the options below.');
  const oneBlock = 'word '.repeat(100);
  assert.equal(q.splitQuestion(oneBlock).context, '');
});

test('step notes panel: formatted lines and code with Copy', () => {
  const html = stepNotes.stepNotesHtml('**Next:** read `schema.sql`\n```sql\nselect <1>\n```');
  assert.match(html, /<strong>Next:<\/strong> read <code><span class="fileref" data-file="schema.sql"[^>]*>schema.sql<\/span><\/code>/, 'file names stay tappable');
  assert.match(html, /data-copy>Copy<\/button><\/div><pre><code>select &lt;1&gt;<\/code>/);
});

test('unfinished or invalid reviews never become an OK verdict or display raw partial JSON', () => {
  for (const raw of [
    '{"verdict":"issues","summary":"SQL problem","issues":[{"problem":"unsafe","fix":"SELECT',
    '{"verdict":"maybe","issues":[]}',
    '{"verdict":"ok"}',
    '{"verdict":"issues","issues":[]}',
  ]) assert.equal(review.parseReview(raw).verdict, 'unclear');
  assert.equal(review.reviewThinking('', '{"verdict":"issues","summary":"SQL problem","issues":[{"fix":"SELECT'), '');
  assert.equal(review.reviewThinking('prior thoughts', '```json\n{"verdict":"issues","issues":['), 'prior thoughts');
});

test('after-turn context preserves intent and ordered changes while omitting read data and sensitive files', () => {
  const turn = load('src/agent/turnReview.ts', 'turn-review-context');
  const history = [
    { role: 'assistant', content: 'First prepare migration, then verify it.', tool_calls: [{ function: { name: 'supabase_execute', arguments: JSON.stringify({ sql: 'alter table orders add column total int' }) } }] },
    { role: 'tool', content: 'private row data MUST_NOT_FORWARD' },
    { role: 'assistant', content: 'Now test the change.', tool_calls: [{ function: { name: 'run_command', arguments: '{"command":"pnpm run build"}' } }, { function: { name: 'read_file', arguments: '{"path":".env.local","content":"SECRET_CONTENT"}' } }] },
  ];
  const messages = turn.turnReviewMessages('update orders', history, 'prepare then verify', ['supabase_execute: done', 'run_command: done']);
  const context = messages[1].content;
  assert.match(context, /First prepare migration/); assert.match(context, /alter table orders/);
  assert.match(context, /Now test/); assert.match(context, /pnpm run build/);
  assert.ok(context.indexOf('alter table') < context.indexOf('pnpm run build'));
  assert.doesNotMatch(context, /MUST_NOT_FORWARD|SECRET_CONTENT/);
  assert.match(context, /independent workspace diffs are omitted/);
  assert.match(messages[0].content, /AFTER/);
});


test('review schema evidence includes bounded signatures, never definitions or query results', () => {
  const messages = [
    {role:'assistant',tool_calls:[{id:'a',function:{name:'supabase_describe',arguments:'{"name":"recalculate_seller_customer"}'}},{id:'b',function:{name:'supabase_query',arguments:'{}'}},{id:'c',function:{name:'supabase_describe',arguments:'{"name":"orders"}'}}]},
    {role:'tool',tool_call_id:'a',content:JSON.stringify([{name:'public.recalculate_seller_customer',args:'p_seller_id uuid, p_phone_number text',returns:'void',definition:'SECRET_BODY',callable_by:['private_role']}])},
    {role:'tool',tool_call_id:'b',content:'PRIVATE_CUSTOMER_ROW'},
    {role:'tool',tool_call_id:'c',content:JSON.stringify({name:'orders',rows:'PRIVATE_ROW'})},
  ];
  const evidence = review.reviewSchemaEvidence(messages);
  assert.match(evidence, /recalculate_seller_customer\(p_seller_id uuid, p_phone_number text\)/);
  assert.doesNotMatch(evidence, /SECRET_BODY|PRIVATE_CUSTOMER_ROW|PRIVATE_ROW|private_role/);
  const msgs = review.reviewMessages(review.draftPlanSubject({title:'fix',steps:[]}), {goal:'anonymous orders',schemaEvidence:evidence});
  assert.match(msgs[1].content, /p_seller_id uuid/);
  assert.match(msgs[1].content, /not function bodies or proof of callers/);
  assert.match(msgs[0].content, /omission is not proof/);
  assert.match(msgs[0].content, /unverified/);
  assert.match(msgs[0].content, /Preserve explicit user requirements/);
});

test('evidence metadata is optional, bounded, escaped on display and included in feedback', () => {
  const r = review.parseReview(JSON.stringify({verdict:'issues',issues:[{severity:'high',problem:'p',fix:'f',evidence:'supabase_describe: signature'}]}));
  assert.equal(r.issues[0].evidence, 'supabase_describe: signature');
  assert.match(review.reviewFeedback(r.issues, '', 'plan'), /Reviewer-cited evidence: supabase_describe: signature/);
  assert.match(review.reviewFeedback([{severity:'medium',problem:'unknown',fix:'check'}]), /did not cite evidence/);
  assert.equal(review.reviewSchemaEvidence([{role:'tool',tool_call_id:'x',content:'sensitive'}]), '');
});


test('schema evidence never crosses into an earlier user request', () => {
  const call = {role:'assistant', tool_calls:[{id:'old',function:{name:'supabase_describe',arguments:'{"name":"private_fn"}'}}]};
  const result = {role:'tool',tool_call_id:'old',content:JSON.stringify([{name:'public.private_fn',args:'user_id uuid',returns:'void'}])};
  assert.equal(review.reviewSchemaEvidence([{role:'user',content:'old'},call,result,{role:'user',content:'new project'}]), '');
});
