import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// A client owns execution and check-running. The gateway only records and gates progress.
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/plans');
function planPath(id) {
  if (!/^plan_[a-f0-9]{32}$/.test(String(id))) throw new Error('Invalid plan id');
  return path.join(DIR, `${id}.json`);
}
function save(plan) {
  fs.mkdirSync(DIR, { recursive: true });
  const target = planPath(plan.id);
  const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
  return plan;
}
export function getPlan(id) { const p = planPath(id); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; }
function requirePlan(id) { const p = getPlan(id); if (!p) throw new Error('Plan not found'); return p; }
export function createPlan(body = {}) {
  if (!Array.isArray(body.stages) || !body.stages.length || body.stages.length > 50) throw new Error('Provide 1 to 50 stages');
  const stages = body.stages.map((s, i) => {
    if (!s || typeof s.prompt !== 'string' || !s.prompt.trim() || s.prompt.length > 20000) throw new Error(`Stage ${i + 1} needs a prompt of at most 20000 characters`);
    const group = String(s.group || '').toUpperCase();
    if (!['OPUS', 'SONNET', 'HAIKU'].includes(group)) throw new Error(`Stage ${i + 1} needs an OPUS, SONNET, or HAIKU group`);
    return { number: i + 1, prompt: s.prompt, group, status: 'pending', receipt: null, checks: [] };
  });
  return save({ id: `plan_${crypto.randomBytes(16).toString('hex')}`, title: String(body.title || 'Plan').slice(0, 200), status: 'active', currentStage: 1, stages, createdAt: new Date().toISOString(), finalVerification: null });
}
export function nextStage(id) {
  const plan = requirePlan(id);
  if (plan.status !== 'active') return { planId: id, status: plan.status, stage: null };
  const stage = plan.stages[plan.currentStage - 1];
  if (!stage) return { planId: id, status: 'needs_final_verification', stage: null };
  const receipt = plan.currentStage > 1 ? plan.stages[plan.currentStage - 2].receipt : null;
  return { planId: id, status: 'active', stage: { number: stage.number, group: stage.group, prompt: stage.prompt, previousReceipt: receipt } };
}
export function completeStage(id, number, body = {}) {
  const plan = requirePlan(id);
  if (plan.status !== 'active' || number !== plan.currentStage) throw new Error('Only the current active stage can be completed');
  const receipt = body.receipt;
  if (typeof receipt !== 'string' || !receipt.trim() || receipt.split(/\r?\n/).length > 10 || Buffer.byteLength(receipt, 'utf8') > 200) throw new Error('Receipt required: at most 10 lines and 200 UTF-8 bytes (a conservative token limit)');
  if (!Array.isArray(body.checks) || !body.checks.length || body.checks.length > 20 || body.checks.some(c => !c || typeof c.name !== 'string' || !c.name.trim() || typeof c.passed !== 'boolean')) throw new Error('Provide check results with name and passed boolean');
  const stage = plan.stages[number - 1];
  stage.checks = body.checks.map(c => ({ name: c.name.slice(0, 300), passed: c.passed, details: String(c.details || '').slice(0, 2000) }));
  if (stage.checks.some(c => !c.passed)) { stage.status = 'failed'; save(plan); return { plan, advanced: false }; }
  stage.status = 'completed'; stage.receipt = receipt; stage.completedAt = new Date().toISOString();
  plan.currentStage++;
  if (plan.currentStage > plan.stages.length) plan.status = 'needs_final_verification';
  save(plan); return { plan, advanced: true };
}
export function finishPlan(id, body = {}) {
  const plan = requirePlan(id);
  if (plan.status !== 'needs_final_verification') throw new Error('Complete all stages before final verification');
  if (typeof body.passed !== 'boolean' || typeof body.summary !== 'string' || !body.summary.trim()) throw new Error('Final verification needs passed and summary');
  plan.finalVerification = { passed: body.passed, summary: body.summary.slice(0, 4000), verifiedAt: new Date().toISOString() };
  if (body.passed) plan.status = 'completed';
  return save(plan);
}
