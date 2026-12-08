import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import openaiRoutes from './routes/openai.js';
import anthropicRoutes from './routes/anthropic.js';
import adminRoutes from './routes/admin.js';
import supabaseRoutes from './routes/supabase.js';
import { flushUsage } from './utils/usageLedger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 4000;
const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  if (req.path.startsWith('/v1')) {
    const start = Date.now();
    console.log(`[REQ] ${req.method} ${req.originalUrl}`);
    res.on('finish', () => {
      console.log(`[RES] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });
  }
  next();
});

const STARTED_AT = new Date().toISOString();
// features: lets diagnostics confirm which fixes the RUNNING gateway has (a restart is needed after a pull).
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'studio-index-ai-gateway', port: PORT, startedAt: STARTED_AT, features: ['flatten-content-v2', 'request-capture', 'cloudflare-null-content', 'invalid-request-failover', 'error-log'] });
});

// Universal AI Client Endpoints (OpenCode Desktop, Antigravity, Claude tools)
app.use('/v1', openaiRoutes);
app.use('/v1', anthropicRoutes);

// Visual Key Manager & Client Configurator API
// Supabase connection + tools (localhost only, checked inside the router)
app.use('/api/supabase', supabaseRoutes);
app.use('/api', adminRoutes);

// Static Visual Dashboard
app.use(express.static(path.join(__dirname, 'public')));

// Save the usage ledger on shutdown (it is otherwise written every few seconds, not per request).
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { flushUsage(); process.exit(0); });
process.once('beforeExit', flushUsage);

app.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Studio Index AI Gateway is live at http://localhost:${PORT}`);
  console.log(`  OpenAI-compatible endpoint:    http://localhost:${PORT}/v1/chat/completions`);
  console.log(`  Anthropic-compatible endpoint: http://localhost:${PORT}/v1/messages\n`);
});
