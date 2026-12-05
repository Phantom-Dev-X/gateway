import { DEFAULT_TEXT_SIZES, TextSizes, clampTextSize } from "../../shared/protocol";

/** The panel's base zoom at 100% (host.css --kairo-scale); the text size multiplies it. */
const BASE_SCALE = 1.2;
let current: TextSizes = { ...DEFAULT_TEXT_SIZES };

/** Apply text sizes as CSS variables: --kairo-scale (everything) and --kz-notes (working notes). */
export function applyTextSizes(sizes: Partial<TextSizes>) {
  current = { text: clampTextSize(sizes.text ?? current.text), notes: clampTextSize(sizes.notes ?? current.notes) };
  const root = document.documentElement.style;
  root.setProperty("--kairo-scale", String(+(BASE_SCALE * current.text / 100).toFixed(4)));
  root.setProperty("--kz-notes", String(current.notes / 100));
}

export const textSizes = (): TextSizes => ({ ...current });

/** Sizes the host put on <body> when it built the page, so the first paint already has them. */
export function applyInitialTextSizes() {
  const d = document.body?.dataset;
  if (d) applyTextSizes({ text: Number(d.textSize) || 100, notes: Number(d.notesSize) || 100 });
}
