#!/usr/bin/env node
// Batch-2 test tool: talk to DeepSeek headlessly (no Chrome) and watch the reply stream live.
//   node cli.js                 → chat mode (type messages; /new starts a fresh chat; /quit exits)
//   node cli.js "message"       → one-shot
//   node cli.js --no-think "…"  → DeepThink off for this request
"use strict";

const path = require("node:path");
const readline = require("node:readline");
const { DeepSeekClient, DeepSeekError, loadConfig } = require("./deepseek-client.js");

const args = process.argv.slice(2);
const noThink = args.includes("--no-think");
const configPath = (args.find((a, i) => args[i - 1] === "--config") || path.join(__dirname, "config.json"));
const text = args.filter((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--config").join(" ").trim();

let cfg;
try { cfg = loadConfig(configPath); }
catch (e) {
  console.error(`Could not read ${configPath}: ${e.message}`);
  console.error("Copy config.example.json to config.json and fill it (the token comes from the bridge's 'Copy token' button).");
  process.exit(1);
}

const client = new DeepSeekClient(cfg);
const DIM = "\x1b[2m", OFF = "\x1b[0m", CYAN = "\x1b[36m", GREEN = "\x1b[32m";

async function ask(message) {
  let thinkLen = 0, ansLen = 0, thinking = false, answered = false;
  process.stdout.write(`${CYAN}DeepSeek${OFF} (${noThink ? "no think" : "DeepThink"})…\n`);
  const r = await client.complete({
    prompt: message,
    thinkingEnabled: !noThink,
    onEvent: (events) => {
      for (const e of events) {
        if (e.type === "fragment") {
          if (e.kind === "THINK" && e.content.length > thinkLen) {
            if (!thinking) { thinking = true; process.stdout.write(`${DIM}── thinking ──\n`); }
            process.stdout.write(DIM + e.content.slice(thinkLen) + OFF);
            thinkLen = e.content.length;
          }
          if (e.kind === "RESPONSE" && e.content.length > ansLen) {
            if (!answered) {
              answered = true;
              if (thinking) process.stdout.write(`${DIM}\n── answer ──${OFF}\n`);
            }
            process.stdout.write(e.content.slice(ansLen));
            ansLen = e.content.length;
          }
        }
        if (e.type === "status" && e.value === "FINISHED") process.stdout.write("\n");
      }
    },
  });
  process.stdout.write(`\n${GREEN}[msg ${r.requestMessageId} → reply ${r.responseMessageId} | tokens ${r.usage ?? "?"} | context ${r.contextPercent ?? "?"}% | session ${r.sessionId}]${OFF}\n`);
  return r;
}

(async () => {
  try {
    if (text) { await ask(text); process.exit(0); }
    console.log("DeepSeek headless chat — /new = fresh chat, /quit = exit");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const loop = () => rl.question("> ", async (line) => {
      const msg = line.trim();
      if (!msg) return loop();
      if (msg === "/quit") return rl.close();
      if (msg === "/new") { await client.newSession(); console.log("Fresh chat ✓"); return loop(); }
      try { await ask(msg); } catch (e) {
        console.error(e instanceof DeepSeekError ? `\n✗ ${e.message}` : e);
      }
      loop();
    });
    loop();
  } catch (e) {
    console.error(e instanceof DeepSeekError ? `✗ ${e.message}` : e);
    process.exit(1);
  }
})();
