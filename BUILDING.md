# Building Kairo

Four things can be built here: the **VS Code extension** and **three Chrome bridges** (DeepSeek, Meta AI,
ChatGPT). The gateway server is optional — the extension can talk to a bridge instead.

Requirements: **Node.js 20 LTS**. `pnpm` only matters for the gateway server and for
`pnpm install` inside `extension/`; if `pnpm` is unavailable, the extension still builds with `npm`/`npx`
and `node esbuild.mjs` (see below).

---

## 1. The extension (`extension/`)

```bash
cd extension
npm install                       # or: pnpm install --frozen-lockfile
npx tsc --noEmit                  # type check — must print nothing
node esbuild.mjs                  # bundles src/ + media/ into out/
node --test tests/                # full suite; at 0.18.40: 666 tests, 664 pass, 2 skip, 0 fail
npx --yes @vscode/vsce package --no-dependencies
# -> extension/kairo-<version>.vsix
```

- The version lives in `extension/package.json`; the packaged file is named from it.
- `pnpm run package` does the same as the last two steps if `pnpm` is available.
- `extension/*.vsix` and `extension/out/` are gitignored — the built file is not committed.
  (A current build is kept in `releases/` for convenience; see §3.)
- Install in VS Code: Extensions → `⋯` → **Install from VSIX**, or
  `code --install-extension extension/kairo-<version>.vsix --force`.

Current version: **0.18.40**.

---

## 2. The bridges (`deepseek-bridge/`, `meta-bridge/`, `chatgpt-bridge/chrome/`)

Each folder **is** the Chrome extension — no build step. Load it unpacked:

1. `chrome://extensions`
2. Turn on **Developer mode**
3. **Load unpacked** → pick the folder

| folder | extension | version | talks on |
|---|---|---|---|
| `deepseek-bridge/` | Kairo DeepSeek Bridge | 0.5.4 | ports 8787–8791 |
| `meta-bridge/` | Kairo Meta AI login bridge | 0.2.3 | ports 8792–8796 |
| `chatgpt-bridge/chrome/` | Kairo ChatGPT bridge | 0.2.5 | see `chatgpt-bridge/README.md` |

To hand someone a `.zip` instead, zip the folder's contents (not the folder itself):

```bash
cd deepseek-bridge && zip -r ../kairo-deepseek-bridge-0.5.4.zip .
cd meta-bridge     && zip -r ../kairo-meta-login-bridge-0.2.3.zip .
```

Notes

- The bridges read the logged-in cookies of the Chrome profile they are loaded in and pass them to
  Kairo on `localhost`. They do not send anything anywhere else.
- If a port in the range is taken, the bridge moves to the next one in its range — the log line names the
  port it bound.
- Bridge tests (where they exist) are plain node files next to the code, e.g.
  `node --test deepseek-bridge/tests/`, `node --test chatgpt-bridge/*.test.cjs`.
- `kairo-meta-login-bridge-0.2.3.zip` in the repository root is a prebuilt copy of `meta-bridge/`.

---

## 3. Releases

`releases/` holds built `.vsix` files for people who just want to install, next to the studio-index-coder
builds. The newest Kairo build is **`releases/kairo-0.18.40.vsix`**. Anything older there is history — pick
by version, newest wins.

---

## 4. The gateway server (optional)

```bash
npm start                 # from the repository root; dashboard on http://localhost:4000
```

See `START_HERE.md` for keys, provider setup and the voice-input model, and `docs/README.md` for the
documentation map. If `gateway` dependencies are already installed with npm, `npm start` works without
installing anything else; otherwise `pnpm install --frozen-lockfile` once first.

---

## 5. Where to read next

| file | why |
|---|---|
| `START_HERE.md` | first-run setup, keys, install order |
| `extension/README.md` | extension development, commands, settings |
| `GATEWAY_FEATURES.md` | image storage, MCP limits, plan stages, shell safety, quotas |
| `KAIRO_ROADMAP.md` | what is planned and what was dropped |
| `CHATGPT-DOM-NOTES.md`, `DEEPSEEK-DOM-NOTES.md`, `DEEPSEEK_MULTIACCOUNT.md` | how each bridge drives its site |
| `TESTING.md` (in the test kit, and §-by-§ in chat history) | every recent build explained in plain language |

Never put API keys, tokens or cookies into the repository.
