// Chat models read text: every image in a chat request (Claude Desktop uploads, screenshots returned
// by tools, images from other OpenAI-style clients) is replaced by an accurate text description made
// by the image models (see DEFAULT_VISION), before the request is routed. Descriptions are cached by
// image hash, so the images a client re-sends with every turn are described only once.
import { analyzeImage } from './imageArchive.js';

const MAX_DOWNLOAD = 5 * 1024 * 1024;

function imageUrlOf(part) {
  if (!part || typeof part !== 'object' || part.type !== 'image_url') return null;
  const u = part.image_url;
  return typeof u === 'string' ? u : typeof u?.url === 'string' ? u.url : null;
}

/** True when any message carries an image part. */
export function hasImageParts(messages) {
  return Array.isArray(messages) && messages.some((m) => Array.isArray(m?.content) && m.content.some((p) => imageUrlOf(p)));
}

async function toDataUrl(url, fetchImpl) {
  if (/^data:image\//i.test(url)) return url;
  if (!/^https?:\/\//i.test(url)) throw new Error('unsupported image address');
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) throw new Error(`not a PNG, JPEG, WebP or GIF image (${type || 'unknown type'})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD) throw new Error('image is larger than 5 MB');
  return `data:${type};base64,${bytes.toString('base64')}`;
}

export function describedImageText(meta, n) {
  const by = meta.describedBy || meta.model || 'an image model';
  return `[Image ${n} (imageId=${meta.imageId}), turned into text by ${by} because the chat model reads text only. Description:\n${meta.summary}\nEnd of image ${n} description. If a needed detail is missing, call inspect_image with imageId ${meta.imageId} and a precise question.]`;
}

/**
 * Replace image parts with their descriptions. Messages whose content ends up text-only become plain
 * strings. Never throws: an image that cannot be described becomes a short note saying so.
 */
export async function describeImageParts(messages, { analyze = analyzeImage, fetchImpl = fetch } = {}) {
  if (!hasImageParts(messages)) return { messages, described: 0, failed: 0 };
  let n = 0; let described = 0; let failed = 0;
  const out = [];
  for (const m of messages) {
    if (!Array.isArray(m?.content) || !m.content.some((p) => imageUrlOf(p))) { out.push(m); continue; }
    const parts = [];
    for (const p of m.content) {
      const url = imageUrlOf(p);
      if (!url) { parts.push(p); continue; }
      n++;
      try {
        const meta = await analyze({ dataUrl: await toDataUrl(url, fetchImpl), filename: `chat-image-${n}` });
        parts.push({ type: 'text', text: describedImageText(meta, n) });
        described++;
      } catch (err) {
        failed++;
        parts.push({ type: 'text', text: `[Image ${n} was attached here but could not be turned into text (${String(err?.message || err).slice(0, 300)}). Tell the user you could not see this image.]` });
      }
    }
    const textOnly = parts.every((p) => typeof p === 'string' || p?.type === 'text');
    out.push({ ...m, content: textOnly ? parts.map((p) => (typeof p === 'string' ? p : p.text)).join('\n\n') : parts });
  }
  return { messages: out, described, failed };
}
