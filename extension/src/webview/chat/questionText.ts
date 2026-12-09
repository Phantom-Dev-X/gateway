/**
 * A long question from Kairo usually has context first (what it found, options, code) and the
 * actual question last. Split it so the card can keep the context in a short scrollable box and
 * show the question itself highlighted at the bottom.
 */
export function splitQuestion(text: string): { context: string; ask: string } {
  const src = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (src.length < 280) return { context: "", ask: src };
  // Paragraphs outside fenced code blocks.
  const blocks: string[] = [];
  let cur: string[] = [];
  let fence = false;
  for (const line of src.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && !line.trim()) { if (cur.length) { blocks.push(cur.join("\n")); cur = []; } continue; }
    cur.push(line);
  }
  if (cur.length) blocks.push(cur.join("\n"));
  if (blocks.length < 2) return { context: "", ask: src };
  // The question: the last paragraph with a question mark (and anything short after it).
  let i = blocks.length - 1;
  while (i > 0 && !/\?/.test(blocks[i].replace(/```[\s\S]*?```/g, "")) && blocks.length - i <= 2) i--;
  if (!/\?/.test(blocks[i])) i = blocks.length - 1;
  const ask = blocks.slice(i).join("\n\n");
  if (i === 0 || /^\s*(```|~~~)/.test(blocks[i]) || ask.length > 900) return { context: "", ask: src };
  return { context: blocks.slice(0, i).join("\n\n"), ask };
}
