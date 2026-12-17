// Netlify Server entry point. It starts the existing pairing site (web.js),
// which listens on process.env.PORT, so no app code changes are needed.
//
// web.js is loaded with a computed specifier on purpose: Netlify inlines
// static local imports into this file, which would break the app's
// `new URL('./pair.html', import.meta.url)` and certificate file lookups.
// Loading it this way keeps the app's files at their original paths.
const app = new URL('../../web.js', import.meta.url).href
await import(app)

export const config = {
  // Files the app reads at runtime, relative to this file.
  includedFiles: ['../../web.js', '../../src/**', '../../certs/**'],
  scale: { max: 1 },
}
