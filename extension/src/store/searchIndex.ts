/**
 * A small in-memory inverted index with BM25 ranking. Used for archived chat, change records and
 * anything else Kairo stores that the model may need to find again quickly.
 */
export const STOP = new Set("the a an and or of to in on for is are was were be it this that with as at by from not no but if then so do does did can will would should could i you we they he she my your our their me us them its into out up about than too very just also have has had".split(" "));

/** Words, identifiers and path parts; camelCase and snake_case are split too, so "readFile" finds "read". */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text || "").toLowerCase().match(/[a-z0-9_$][a-z0-9_$.-]*/g) || []) {
    const word = raw.replace(/[.-]+$/, "");
    if (word.length < 2 || word.length > 60) continue;
    if (!STOP.has(word)) out.push(word);
    if (/[._\-/$]/.test(word)) for (const part of word.split(/[._\-/$]+/)) if (part.length >= 2 && !STOP.has(part)) out.push(part);
  }
  return out;
}

export function splitCamel(text: string): string {
  return String(text || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

export class SearchIndex {
  private postings = new Map<string, Map<string, number>>();
  private lengths = new Map<string, number>();
  private totalLength = 0;

  get size() { return this.lengths.size; }

  add(id: string, text: string | string[]) {
    if (this.lengths.has(id)) this.remove(id);
    const terms = Array.isArray(text) ? text : tokenize(splitCamel(text));
    const counts = new Map<string, number>();
    for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
    for (const [t, n] of counts) {
      let p = this.postings.get(t);
      if (!p) this.postings.set(t, (p = new Map()));
      p.set(id, n);
    }
    this.lengths.set(id, terms.length);
    this.totalLength += terms.length;
  }

  remove(id: string) {
    const len = this.lengths.get(id);
    if (len === undefined) return;
    for (const [t, p] of this.postings) { if (p.delete(id) && !p.size) this.postings.delete(t); }
    this.lengths.delete(id);
    this.totalLength -= len;
  }

  /** Best matches first. `filter` limits the candidates (e.g. one chat). Prefix matches count at half weight. */
  search(query: string, limit = 10, filter?: (id: string) => boolean): { id: string; score: number }[] {
    const terms = [...new Set(tokenize(splitCamel(query)))];
    if (!terms.length || !this.lengths.size) return [];
    const N = this.lengths.size;
    const avg = this.totalLength / N || 1;
    const scores = new Map<string, number>();
    const k1 = 1.2, b = 0.75;
    for (const term of terms) {
      const lists: [Map<string, number>, number][] = [];
      const exact = this.postings.get(term);
      if (exact) lists.push([exact, 1]);
      if (term.length >= 3) for (const [t, p] of this.postings) if (t !== term && t.startsWith(term)) lists.push([p, 0.5]);
      for (const [p, weight] of lists) {
        const idf = Math.log(1 + (N - p.size + 0.5) / (p.size + 0.5));
        for (const [id, tf] of p) {
          if (filter && !filter(id)) continue;
          const len = this.lengths.get(id) || 1;
          const s = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avg))) * weight;
          scores.set(id, (scores.get(id) || 0) + s);
        }
      }
    }
    return [...scores].map(([id, score]) => ({ id, score })).sort((x, y) => y.score - x.score).slice(0, limit);
  }
}

/** The most distinctive terms of a text, for storing a compact index entry instead of the full text. */
export function keyTerms(text: string, max = 400): string[] {
  const counts = new Map<string, number>();
  for (const t of tokenize(splitCamel(text))) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, max).map(([t]) => t);
}
