/**
 * fetch_url (gateway) describes each screenshot section of a page and names its stored imageId.
 * These helpers find those IDs so Kairo can show the screenshots in the chat.
 */
export interface PageImageRef { id: string; caption: string }

export function pageImageRefs(output: string, max = 4): PageImageRef[] {
  const refs: PageImageRef[] = [];
  const seen = new Set<string>();
  const add = (id: string, caption: string) => { if (!seen.has(id) && refs.length < max) { seen.add(id); refs.push({ id, caption }); } };
  const text = String(output || "");
  for (const m of text.matchAll(/^## Screenshot, section (\d+) of (\d+) \(page pixels (\d+)-(\d+)\)[^\n]*?imageId=(image_[a-f0-9]{64})/gm)) {
    add(m[5], `Section ${m[1]} of ${m[2]} · ${m[3]}–${m[4]} px`);
  }
  for (const m of text.matchAll(/Screenshot of the top (\d+) px \(imageId=(image_[a-f0-9]{64})/g)) add(m[2], `Top ${m[1]} px`);
  return refs;
}

/** The URL fetch_url was called with, for the strip title. */
export function fetchedUrl(args: string): string {
  try { const u = JSON.parse(args || "{}").url; return typeof u === "string" ? u.slice(0, 300) : ""; } catch { return ""; }
}
