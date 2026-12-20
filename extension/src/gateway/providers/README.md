# Model providers

`shared/models.ts` is the picker/validation source of truth. Each model entry names a `backend`:

- `gateway` — local gateway server (OPUS, SONNET, HAIKU, and new server-routed models)
- `chatgpt` — user's paired ChatGPT tab
- `deepseek` — user's logged-in DeepSeek web session
- `meta` — WhatsApp / Meta bridge

`GatewayClient` handles gateway health, settings, plans, and other utility endpoints. Chat requests go through `ProviderRegistry`, which maps the model's backend to one provider instance. Provider-specific streaming, validation, and completion behavior belongs in that provider file.

## Add or remove a model

- **Add a model using an existing backend:** add one entry to `MODELS` in `shared/models.ts`, choosing its backend. `GatewayModel` is inferred from the list, and provider dispatch is automatic.
- **Add a new backend:** add a provider implementation here, add its backend name to `ModelBackend`, and map the provider once in `providers/index.ts`; then add the model's one-line entry in `shared/models.ts`.
- **Remove a model:** remove its ID and `MODELS` entry from `shared/models.ts`. Remove a backend/provider file only if no remaining model uses it.

The stream callback/result types are in `types.ts`; routing errors and usage parsing are in `../errors.ts`, `../types.ts`, and `../usage.ts`. Keep `client.ts` as a dispatcher rather than adding model-specific branches there.
