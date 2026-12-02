// ---------------------------------------------------------------------------
// DROP-IN for: c:\Users\PATRICK\Desktop\gateway\src\routes\admin.js
// The gateway source was not available in this workspace, so paste this in.
// It wires GET /api/memory → recallMemory({ id, query }) → { entries }.
// ---------------------------------------------------------------------------

import { recallMemory } from "../utils/memoryArchive.js";

/**
 * GET /api/memory?id=snap_...&query=text
 * Returns { entries: [...] } for the extension's recall_memory tool.
 */
export function registerMemoryRoute(app) {
  app.get("/api/memory", async (req, res) => {
    try {
      const id = typeof req.query.id === "string" ? req.query.id : undefined;
      const query = typeof req.query.query === "string" ? req.query.query : undefined;
      const result = await recallMemory({ id, query });
      // Normalize: recallMemory may return { entries } or an array / single entry
      const entries = Array.isArray(result)
        ? result
        : result && Array.isArray(result.entries)
          ? result.entries
          : result
            ? [result]
            : [];
      res.json({ entries });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });
}

// If admin.js already exports a single `register(app)` / router setup, call:
//   registerMemoryRoute(app);
// inside that function (alongside your existing /api/state and /api/mode routes).
//
// If admin.js uses `export const router = express.Router()` then:
//   router.get("/api/memory", async (req, res) => { ...same handler body... });
//
// Restart the gateway after saving. Smoke test:
//   curl http://localhost:4000/api/memory
//   → {"entries":[...]}  (or {"entries":[]} when empty)
