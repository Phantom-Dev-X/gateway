import { STOP } from "../store/searchIndex";

/**
 * BM25 over code chunks, built for many documents that change often: numeric ids, postings as
 * flat [id, tf, id, tf…] arrays (a fraction of the memory of nested Maps), deletes as tombstones
 * compacted in bulk, and prefix lookups through a lazily sorted term list.
 */
export class LexicalIndex {
  private postings = new Map<string, number[]>();
  private lengths = new Map<number, number>();
  private totalLength = 0;
  private dead = 0;
  private sorted: string[] | null = null;

  get size() { return this.lengths.size; }
  get terms() { return this.postings.size; }

  /** `terms` may repeat a term to weight it (path and symbol names are added several times). */
  add(id: number, terms: string[], maxUnique = 240) {
    const counts = new Map<string, number>();
    for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
    this.addCounts(id, counts, terms.length, maxUnique);
  }

  /** Add a document from precomputed term counts (`length` = total weighted terms). */
  addCounts(id: number, counts: Map<string, number>, length: number, maxUnique = 240) {
    if (this.lengths.has(id)) this.remove(id);
    let entries = [...counts];
    if (entries.length > maxUnique) entries = entries.sort((a, b) => b[1] - a[1]).slice(0, maxUnique);
    for (const [t, n] of entries) {
      let p = this.postings.get(t);
      if (!p) { this.postings.set(t, (p = [])); this.sorted = null; }
      p.push(id, n);
    }
    this.lengths.set(id, length);
    this.totalLength += length;
  }

  remove(id: number) {
    const len = this.lengths.get(id);
    if (len === undefined) return;
    this.lengths.delete(id);
    this.totalLength -= len;
    this.dead++;
    if (this.dead > 4000 && this.dead > this.lengths.size) this.compact();
  }

  /** Drop tombstoned entries from every posting list. */
  compact() {
    for (const [t, p] of this.postings) {
      const next: number[] = [];
      for (let i = 0; i < p.length; i += 2) if (this.lengths.has(p[i])) next.push(p[i], p[i + 1]);
      if (next.length) this.postings.set(t, next); else { this.postings.delete(t); this.sorted = null; }
    }
    this.dead = 0;
  }

  private prefixed(term: string): string[] {
    if (!this.sorted) this.sorted = [...this.postings.keys()].sort();
    const s = this.sorted;
    let lo = 0, hi = s.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid] < term) lo = mid + 1; else hi = mid; }
    const out: string[] = [];
    for (let i = lo; i < s.length && s[i].startsWith(term) && out.length < 200; i++) if (s[i] !== term) out.push(s[i]);
    return out;
  }

  search(query: string, limit = 10, filter?: (id: number) => boolean): { id: number; score: number }[] {
    const terms = [...new Set(codeTerms(query))];
    if (!terms.length || !this.lengths.size) return [];
    const N = this.lengths.size;
    const avg = this.totalLength / N || 1;
    const k1 = 1.2, b = 0.75;
    const scores = new Map<number, number>();
    const matchedTerms = new Map<number, number>();
    for (const term of terms) {
      const lists: [number[], number][] = [];
      const exact = this.postings.get(term);
      if (exact) lists.push([exact, 1]);
      if (term.length >= 3) for (const t of this.prefixed(term)) lists.push([this.postings.get(t)!, 0.5]);
      const seen = new Set<number>();
      for (const [p, weight] of lists) {
        const df = p.length / 2;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        for (let i = 0; i < p.length; i += 2) {
          const id = p[i];
          const len = this.lengths.get(id);
          if (len === undefined || (filter && !filter(id))) continue;
          const tf = p[i + 1];
          scores.set(id, (scores.get(id) || 0) + idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avg))) * weight);
          if (!seen.has(id)) { seen.add(id); matchedTerms.set(id, (matchedTerms.get(id) || 0) + 1); }
        }
      }
    }
    // Chunks that contain more of the query's words rank first (coordination bonus).
    return [...scores]
      .map(([id, score]) => ({ id, score: score * (1 + (matchedTerms.get(id)! - 1) / terms.length) }))
      .sort((x, y) => y.score - x.score)
      .slice(0, limit);
  }
}

const CODE_STOP = new Set(["const", "let", "var", "return", "function", "import", "export", "from", "true", "false", "null", "undefined", "await", "async", "new", "this", "self", "def", "public", "private", "static", "void", "string", "number", "else", "elif", "where", "how", "what", "which", "code", "file", "handled", "handle", "handles", "find", "does", "used"]);

const NUM = /^\d+$/;
const PARTS = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g;
const SPLITTABLE = /[a-z][A-Z]|[A-Z]{2}[a-z]|[_$]|[A-Za-z][0-9]|[0-9][A-Za-z]/;

/**
 * Search terms for code, in one pass: each identifier as a whole (lowercased) plus its
 * camelCase / snake_case / digit parts, so "rateLimit", "rate_limit" and "rate limit" all meet.
 * Keywords and pure numbers are dropped.
 */
const termCache = new Map<string, readonly string[]>();
function expand(word: string): readonly string[] {
  let t = termCache.get(word);
  if (t) return t;
  const out: string[] = [];
  const low = word.toLowerCase();
  if (!CODE_STOP.has(low) && !STOP.has(low)) out.push(low);
  if (SPLITTABLE.test(word)) {
    const parts = word.match(PARTS);
    if (parts && parts.length > 1) for (const part of parts) {
      if (part.length < 2 || NUM.test(part)) continue;
      const lp = part.toLowerCase();
      if (!CODE_STOP.has(lp) && !STOP.has(lp) && lp !== low) out.push(lp);
    }
  }
  if (termCache.size > 300000) termCache.clear();
  termCache.set(word, (t = out));
  return t;
}

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/g;

export function codeTerms(text: string): string[] {
  const out: string[] = [];
  IDENT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENT.exec(text))) {
    const w = m[0];
    if (w.length < 2 || w.length > 60) continue;
    for (const t of expand(w)) out.push(t);
  }
  return out;
}

/** Count terms of `text` into `counts` (each occurrence × weight); returns how many were added. */
export function countTerms(text: string, counts: Map<string, number>, weight = 1): number {
  let n = 0;
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const w = m[0];
    if (w.length < 2 || w.length > 60) continue;
    for (const t of expand(w)) { counts.set(t, (counts.get(t) || 0) + weight); n += weight; }
  }
  return n;
}
