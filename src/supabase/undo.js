// Undo a change Kairo made, from the backup record the change returned. Only records this gateway
// signed are accepted (a backup file edited by hand, or copied from someone else's repo, is refused).
import { runSql, SupabaseError } from './api.js';
import { setupSql, ddlConflicts, undoSteps, undoSql, buildRecord, verifyRecord, describeRecord, FK_EDGES_SQL } from './track.js';
import { undoSettings, changeOutput, checkTarget } from './tools.js';

function check({ connection, project, record, sig }) {
  checkTarget(connection, project);
  if (!record || typeof record !== 'object' || record.v !== 1) throw new SupabaseError('That is not a Kairo change backup.', 400);
  if (!verifyRecord(record, sig)) throw new SupabaseError('This backup was not made by this gateway or was edited, so Kairo will not run it.', 400);
  if (record.project !== project) throw new SupabaseError(`This change was made in project ${record.project}, but this workspace uses ${project}. Switch the project in Settings → Supabase to undo it.`, 400);
  if (!record.undoable) throw new SupabaseError('This change has nothing Kairo can undo.', 400);
}

async function currentSnapshot(ctx) {
  const rows = await runSql(ctx.connection, ctx.ref, `${setupSql().join(';\n')};\nselect kairo.snapshot() as s`, { fetchImpl: ctx.fetchImpl, timeoutMs: 120000 });
  return Array.isArray(rows) ? rows[0]?.s : null;
}

async function fkEdges(ctx, record) {
  if (!record.rows?.length) return [];
  const rows = await runSql(ctx.connection, ctx.ref, FK_EDGES_SQL, { readOnly: true, fetchImpl: ctx.fetchImpl });
  return (Array.isArray(rows) ? rows : []).map((r) => [r.child, r.parent]);
}

/** What an undo would do, and what changed since (conflicts), for the confirm card. */
export async function previewUndo({ connection, project, record, sig, fetchImpl = fetch }) {
  check({ connection, project, record, sig });
  if (record.settings) {
    return { steps: Object.keys(record.settings.old || {}).map((k) => ({ phase: 'A', label: `Put back ${record.settings.area} setting ${k}` })), conflicts: [], notes: record.notes || [], lines: describeRecord(record) };
  }
  const ctx = { connection, ref: project, fetchImpl };
  const conflicts = record.ddl?.length ? ddlConflicts(record, await currentSnapshot(ctx)) : [];
  return { steps: undoSteps(record, { fkEdges: await fkEdges(ctx, record) }).map((s) => ({ phase: s.phase, label: s.label })), conflicts, notes: record.notes || [], lines: describeRecord(record) };
}

/** Run the undo. Returns { output, record } (the undo is itself backed up, so it can be undone). */
export async function runUndo({ connection, project, record, sig, force = false, fetchImpl = fetch }) {
  check({ connection, project, record, sig });
  const ctx = { connection, ref: project, fetchImpl };
  if (record.settings) return undoSettings(ctx, record);
  if (!force && record.ddl?.length) {
    const conflicts = ddlConflicts(record, await currentSnapshot(ctx));
    if (conflicts.length) throw Object.assign(new SupabaseError(`Undo stopped: the database changed after this change was made (${conflicts.join('; ')}). Nothing was undone. Choose "Undo anyway" to overwrite those later changes.`, 409), { conflicts });
  }
  const u = undoSql(record, { force, fkEdges: await fkEdges(ctx, record) });
  const rows = await runSql(connection, project, u.sql, { fetchImpl, timeoutMs: 170000 });
  const rec = buildRecord({
    result: Array.isArray(rows) ? rows[0] : rows, tool: 'undo', title: `Undo: ${record.title}`.slice(0, 200),
    sql: u.migrationSql || '-- undo: rows only', migrationSql: u.migrationSql, project, historyName: u.historyName, undoOf: record.id
  });
  const done = (rec.results || []).reduce((n, r) => n + (Number(r.done) || 0), 0);
  return { output: changeOutput(rec, { extra: `Undid "${record.title}"${done ? ` (${done} row${done === 1 ? '' : 's'} put back)` : ''}.` }), record: rec };
}
