// Full-page website capture for fetch_url, without extra dependencies: headless Edge (or Chrome)
// driven over its DevTools pipe (--remote-debugging-pipe: JSON messages separated by NUL on fd 3/4).
// Returns the page's structure, its real computed styles (colours, fonts, key element styles),
// the visible text, optional cleaned HTML, and the full page as screenshot sections.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PAGE_WIDTH = 1440;
export const SECTION_HEIGHT = 1100;
export const MAX_SECTIONS = 4;
export const SECTION_TEXT_LIMIT = 9000;

/** Runs inside the page. Must be self-contained (it is sent as a string). */
export function extractPage(includeHtml) {
  const clean = (s, n = 160) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const hex = (c) => {
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c || '');
    if (!m) return null;
    if (m[4] !== undefined && Number(m[4]) < 0.05) return null;
    const h = [m[1], m[2], m[3]].map((v) => Math.round(Number(v)).toString(16).padStart(2, '0')).join('');
    return `#${h}${m[4] !== undefined && Number(m[4]) < 1 ? ` (${Math.round(Number(m[4]) * 100)}% opacity)` : ''}`;
  };
  const out = { title: document.title, url: location.href, lang: document.documentElement.lang || '', description: '', outline: [], styles: {}, palette: [], fonts: [], cssVariables: [], text: '', html: '', height: 0 };
  try { out.description = clean(document.querySelector('meta[name="description"]')?.content, 300); } catch { /* none */ }
  try {
    out.height = Math.min(20000, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
  } catch { out.height = 0; }
  // Structure in document order: landmarks, headings, links in nav, buttons, form fields, images.
  try {
    const sel = 'header,nav,main,section,article,aside,footer,form,h1,h2,h3,h4,h5,h6,button,[role="button"],a,input,textarea,select,img,video,table';
    let links = 0;
    for (const el of document.querySelectorAll(sel)) {
      if (out.outline.length >= 220) break;
      if (!visible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const r = el.getBoundingClientRect();
      const at = `@y${Math.round(r.top + window.scrollY)}`;
      const id = el.id ? `#${el.id}` : '';
      if (/^h[1-6]$/.test(tag)) out.outline.push(`${tag.toUpperCase()} ${at}: ${clean(el.innerText, 200)}`);
      else if (['header', 'nav', 'main', 'section', 'article', 'aside', 'footer', 'form'].includes(tag)) {
        const label = el.getAttribute('aria-label') || '';
        out.outline.push(`<${tag}${id}${label ? ` "${clean(label, 60)}"` : ''}> ${at} ${Math.round(r.width)}x${Math.round(r.height)}px`);
      } else if (tag === 'button' || el.getAttribute('role') === 'button') out.outline.push(`button ${at}: "${clean(el.innerText || el.getAttribute('aria-label') || el.title, 80)}"`);
      else if (tag === 'a') {
        const inNav = el.closest('nav,header,footer');
        const looksLikeButton = /btn|button|cta/i.test(el.className || '') || (getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)' && clean(el.innerText).length < 40);
        if ((inNav || looksLikeButton) && links < 80) { links++; out.outline.push(`${looksLikeButton ? 'link-button' : 'link'} ${at}: "${clean(el.innerText || el.getAttribute('aria-label'), 80)}" -> ${clean(el.getAttribute('href'), 120)}`); }
      } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const label = (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText) || el.getAttribute('aria-label') || el.placeholder || el.name || '';
        out.outline.push(`${tag}${el.type ? `[${el.type}]` : ''} ${at}: "${clean(label, 80)}"`);
      } else if (tag === 'img' || tag === 'video') {
        if (r.width >= 24 && r.height >= 24) out.outline.push(`${tag} ${at} ${Math.round(r.width)}x${Math.round(r.height)}px alt="${clean(el.getAttribute('alt'), 100)}" src=${clean((el.currentSrc || el.src || '').split('/').pop(), 80)}`);
      } else if (tag === 'table') out.outline.push(`table ${at}: ${el.rows?.length || 0} rows`);
    }
  } catch (err) { out.outline.push(`(structure unavailable: ${String(err && err.message || err)})`); }
  // Computed styles of the key elements (real values, not guesses from a screenshot).
  try {
    const pick = (el) => {
      if (!el) return undefined;
      const cs = getComputedStyle(el);
      const s = { color: hex(cs.color), background: hex(cs.backgroundColor) || (cs.backgroundImage !== 'none' ? clean(cs.backgroundImage, 160) : null), font: `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${clean(cs.fontFamily, 100)}` };
      if (cs.borderRadius !== '0px') s.radius = cs.borderRadius;
      if (cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none') s.border = `${cs.borderTopWidth} ${cs.borderTopStyle} ${hex(cs.borderTopColor)}`;
      if (cs.boxShadow !== 'none') s.shadow = clean(cs.boxShadow, 120);
      if (['BUTTON', 'A', 'INPUT'].includes(el.tagName)) s.padding = cs.padding;
      return s;
    };
    const first = (q) => [...document.querySelectorAll(q)].find(visible);
    const cta = [...document.querySelectorAll('button,a,[role="button"]')].find((el) => visible(el) && hex(getComputedStyle(el).backgroundColor) && clean(el.innerText).length > 0 && clean(el.innerText).length < 40);
    const entries = { page: document.body, header: first('header,nav'), h1: first('h1'), h2: first('h2'), h3: first('h3'), paragraph: first('p'), link: first('main a,section a,p a') || first('a'), primaryButton: cta, input: first('input:not([type="hidden"]),textarea'), card: first('[class*="card"],article'), footer: first('footer') };
    for (const [k, el] of Object.entries(entries)) { const v = pick(el); if (v) out.styles[k] = v; }
    if (out.styles.page && !out.styles.page.background) out.styles.page.background = hex(getComputedStyle(document.documentElement).backgroundColor) || '#ffffff (browser default, nothing set)';
  } catch { /* styles unavailable */ }
  // Palette and fonts by how often they appear on visible elements.
  try {
    const colors = new Map(); const fonts = new Map();
    const add = (map, key, weight = 1) => { if (key) map.set(key, (map.get(key) || 0) + weight); };
    let n = 0;
    for (const el of document.body.querySelectorAll('*')) {
      if (n++ > 2500) break;
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      const direct = [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
      if (direct) { add(colors, `text ${hex(cs.color)}`); add(fonts, clean(cs.fontFamily, 100)); }
      add(colors, hex(cs.backgroundColor) && `background ${hex(cs.backgroundColor)}`);
      if (cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none') add(colors, hex(cs.borderTopColor) && `border ${hex(cs.borderTopColor)}`);
    }
    out.palette = [...colors].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, v]) => `${k} (${v}x)`);
    out.fonts = [...fonts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} (${v}x)`);
  } catch { /* palette unavailable */ }
  // CSS custom properties declared on :root (design tokens), from readable stylesheets.
  try {
    const vars = [];
    const rootStyle = getComputedStyle(document.documentElement);
    for (const sheet of document.styleSheets) {
      let rules; try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of rules || []) {
        if (vars.length >= 60) break;
        if (rule.selectorText && /(^|,)\s*(:root|html)\s*(,|$)/.test(rule.selectorText)) {
          for (const prop of rule.style) if (prop.startsWith('--')) vars.push(`${prop}: ${clean(rootStyle.getPropertyValue(prop) || rule.style.getPropertyValue(prop), 80)}`);
        }
      }
    }
    out.cssVariables = [...new Set(vars)].slice(0, 60);
  } catch { /* none */ }
  try { out.text = (document.body.innerText || '').replace(/\n{3,}/g, '\n\n').trim(); } catch { out.text = ''; }
  if (includeHtml) {
    try {
      const copy = document.documentElement.cloneNode(true);
      copy.querySelectorAll('script,noscript,template,iframe,link[rel="preload"],link[rel="prefetch"]').forEach((e) => e.remove());
      copy.querySelectorAll('svg').forEach((e) => { e.innerHTML = ''; });
      copy.querySelectorAll('style').forEach((e) => { if (e.textContent.length > 4000) e.textContent = `${e.textContent.slice(0, 4000)} /* …trimmed */`; });
      copy.querySelectorAll('[src^="data:"],[href^="data:"]').forEach((e) => { for (const a of ['src', 'href']) if ((e.getAttribute(a) || '').startsWith('data:')) e.setAttribute(a, 'data:…'); });
      out.html = copy.outerHTML.replace(/<!--[\s\S]*?-->/g, '').replace(/\s{2,}/g, ' ');
    } catch { out.html = ''; }
  }
  return out;
}

/** Minimal DevTools-protocol client over the browser's pipe. */
export function cdpOverPipe(writable, readable) {
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const listeners = new Set();
  readable.setEncoding('utf8');
  readable.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\0')) >= 0) {
      const raw = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let msg; try { msg = JSON.parse(raw); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'DevTools error')); else resolve(msg.result || {});
      } else if (msg.method) for (const l of listeners) l(msg);
    }
  });
  const fail = (err) => { for (const { reject } of pending.values()) reject(err); pending.clear(); };
  readable.on('error', fail);
  readable.on('close', () => fail(new Error('browser closed')));
  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        writable.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      });
    },
    waitFor(method, sessionId, timeoutMs) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => { listeners.delete(l); resolve(false); }, timeoutMs);
        const l = (msg) => { if (msg.method === method && (!sessionId || msg.sessionId === sessionId)) { clearTimeout(timer); listeners.delete(l); resolve(true); } };
        listeners.add(l);
      });
    }
  };
}

export function findBrowser() {
  const env = process.env;
  const candidates = process.platform === 'win32' ? [
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe')] : [])
  ] : process.platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ] : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

/**
 * Open the page, let it render (scrolling once so lazy content loads), extract it, and capture up to
 * MAX_SECTIONS screenshot sections of SECTION_HEIGHT px (JPEG) from the top of the page.
 */
export async function capturePage(url, { screenshot = true, includeHtml = false, timeoutMs = 45000, browser = findBrowser(), spawnImpl = spawn } = {}) {
  if (!browser) throw new Error('Microsoft Edge or Google Chrome was not found.');
  const profile = path.join(os.tmpdir(), `kairo-page-${crypto.randomBytes(4).toString('hex')}`);
  const child = spawnImpl(browser, [
    '--headless=new', '--disable-gpu', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--disable-extensions',
    `--window-size=${PAGE_WIDTH},900`, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const deadline = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
  try {
    const cdp = cdpOverPipe(child.stdio[3], child.stdio[4]);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const s = (method, params) => cdp.send(method, params, sessionId);
    await s('Page.enable');
    await s('Emulation.setDeviceMetricsOverride', { width: PAGE_WIDTH, height: 900, deviceScaleFactor: 1, mobile: false });
    const loaded = cdp.waitFor('Page.loadEventFired', sessionId, 20000);
    const nav = await s('Page.navigate', { url });
    if (nav.errorText) throw new Error(`could not open the page (${nav.errorText})`);
    await loaded;
    // Scroll through once so lazy-loaded images and sections appear, then back to the top.
    await s('Runtime.evaluate', { expression: `(async () => { const H = Math.min(document.documentElement.scrollHeight, 20000); for (let y = 0; y < H; y += 700) { window.scrollTo(0, y); await new Promise(r => setTimeout(r, 120)); } window.scrollTo(0, 0); await new Promise(r => setTimeout(r, 800)); })()`, awaitPromise: true, timeout: 8000 }).catch(() => {});
    const evaluated = await s('Runtime.evaluate', { expression: `(${extractPage.toString()})(${includeHtml ? 'true' : 'false'})`, returnByValue: true, timeout: 10000 });
    const page = evaluated?.result?.value;
    if (!page || typeof page !== 'object') throw new Error('could not read the page');
    const sections = [];
    if (screenshot) {
      const height = Math.max(900, Number(page.height) || 900);
      for (let i = 0, top = 0; i < MAX_SECTIONS && top < height; i++, top += SECTION_HEIGHT) {
        const h = Math.min(SECTION_HEIGHT, height - top);
        const shot = await s('Page.captureScreenshot', { format: 'jpeg', quality: 85, captureBeyondViewport: true, clip: { x: 0, y: top, width: PAGE_WIDTH, height: h, scale: 1 } });
        if (shot?.data) sections.push({ top, bottom: top + h, data: shot.data });
      }
    }
    await cdp.send('Browser.close').catch(() => {});
    return { ...page, sections, totalHeight: Number(page.height) || 0 };
  } finally {
    clearTimeout(deadline);
    try { child.kill(); } catch { /* gone */ }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* in use */ } }, 1500);
  }
}

/** The fetch_url answer, kept within a size the chat models can take. */
export function formatPage(page, { described = [], includeHtml = false, textLimit } = {}) {
  const limit = textLimit ?? (described.length ? 8000 : 15000);
  const out = [`URL: ${page.url}`, `Title: ${page.title || '(none)'}`];
  if (page.description) out.push(`Meta description: ${page.description}`);
  out.push(`Page size: ${PAGE_WIDTH} px wide, ${page.totalHeight || page.height || '?'} px tall${page.lang ? `; language: ${page.lang}` : ''}`);
  if (page.outline?.length) out.push(`## Page structure (top to bottom; @y = pixels from the top)\n${page.outline.join('\n').slice(0, 7000)}`);
  const styleLines = Object.entries(page.styles || {}).map(([k, v]) => `${k}: ${Object.entries(v).filter(([, x]) => x).map(([a, b]) => `${a} ${b}`).join('; ')}`);
  if (styleLines.length || page.palette?.length || page.fonts?.length || page.cssVariables?.length) {
    out.push(`## Design (real computed CSS values, not estimates)\n${styleLines.join('\n')}${page.palette?.length ? `\nMost used colours: ${page.palette.join(', ')}` : ''}${page.fonts?.length ? `\nFonts: ${page.fonts.join(', ')}` : ''}${page.cssVariables?.length ? `\nCSS variables on :root: ${page.cssVariables.join('; ')}` : ''}`.slice(0, 6000));
  }
  const text = String(page.text || '');
  out.push(`## Visible text${text.length > limit ? ` (first ${limit} of ${text.length} characters)` : ''}\n${text.slice(0, limit) || '(no text)'}`);
  for (const d of described) {
    const body = String(d.text || '');
    const shown = body.length > SECTION_TEXT_LIMIT ? `${body.slice(0, SECTION_TEXT_LIMIT)}\n(…description shortened here; the full text is stored: recall_memory id ${d.imageId})` : body;
    out.push(`## Screenshot, section ${d.index} of ${d.total} (page pixels ${d.top}-${d.bottom})${d.imageId ? `, imageId=${d.imageId}` : ''}${d.by ? `, described by ${d.by}` : ''}\n${shown}`);
  }
  if (page.sectionsSkipped) out.push(`(The page continues below ${page.sectionsSkipped} px; only the first ${MAX_SECTIONS} screenshot sections were described.)`);
  if (includeHtml) out.push(`## HTML (scripts removed, SVG contents and long styles trimmed)\n${String(page.html || '(unavailable)').slice(0, 30000)}`);
  return out.join('\n\n---\n\n');
}
