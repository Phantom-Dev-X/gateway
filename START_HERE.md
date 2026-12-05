# Start here

1. Install Node.js 20 LTS. If gateway dependencies are already installed with npm, keep them and run `npm start` from the repository root (no installation or download). Otherwise, install pnpm 10.28.2 and run `pnpm install --frozen-lockfile` once before `npm start`. On Windows, `npm install -g pnpm@10.28.2` installs pnpm once; reopen the terminal if needed.
2. Open the gateway dashboard at http://localhost:4000 and add provider API keys; stage execution needs a Groq key and normal chat and final review need a non-Groq provider.
3. In VS Code choose Extensions → ⋯ → Install from VSIX and select `releases/studio-index-coder-0.8.0.vsix`. Open the Studio Index Coder sidebar.
4. To approve image re-checks via the extension, set a unique random `IMAGE_INSPECTION_APPROVAL_SECRET` of at least 32 characters in the gateway process environment, restart it, and enter that secret only in VS Code's password prompt after approving. Use localhost or secure HTTPS; keep the secret away from AI-accessible files and shell processes.
5. Images are described by the IMAGE MODELS list on the dashboard (Intelligence Groups tab): the first enabled model with an active key that works is used. Cloudflare needs an account ID on its key; the Cloudflare path is not live-tested and quota/billing apply.

See `extension/README.md` and `GATEWAY_FEATURES.md` for image storage, MCP limitations, plan stages, shell safety, provider quotas, and supported formats. Never put API keys or secrets into the repository. Install extension dependencies with `cd extension` and `pnpm install --frozen-lockfile` to rebuild the VSIX with `pnpm run package`.
