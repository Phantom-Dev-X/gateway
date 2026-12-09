let state = {
  providers: [],
  customProviders: [],
  keys: [],
  groups: {},
  groupDescriptions: {}
};
let modelTestModels = [];

const $ = (sel) => document.querySelector(sel);

function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'usage') loadUsage();
  });
});

// Load full state
async function loadState() {
  state = await api('/api/state');
  const modeBtn = $('#mode-toggle-btn');
  if (modeBtn && state.mode) {
    modeBtn.textContent = `Mode: ${state.mode.toUpperCase()}`;
  }
  const savedEl = $('#tokens-saved-pill');
  if (savedEl && state.tokenStats) {
    const saved = Number(state.tokenStats.totalTokensSaved || 0).toLocaleString();
    const archived = Number(state.archiveStats?.totalEntries || 0);
    savedEl.textContent = `Tokens Saved: ${saved}${archived ? ` · ${archived} archived` : ''}`;
  }
  renderProviderDropdown();
  renderKeysTable();
  renderModelTestKeys();
  renderCustomProviders();
  renderGroups();
  renderVision();
}

$('#mode-toggle-btn')?.addEventListener('click', async () => {
  const order = ['plan', 'build', 'teach'];
  const next = order[(order.indexOf(state.mode) + 1) % order.length];
  await api('/api/mode', { method: 'POST', body: JSON.stringify({ mode: next }) });
  showToast(`Switched to ${next.toUpperCase()} mode`);
  await loadState();
});

function getProviderName(id) {
  return state.providers.find((p) => p.id === id)?.name || id;
}

function hasActiveKey(providerId) {
  return state.keys.some((k) => k.providerId === providerId && k.enabled && k.status === 'Active');
}

function renderProviderDropdown() {
  const select = $('#provider-select');
  const current = select.value;
  select.innerHTML = '<option value="">Auto-detect or select...</option>';

  for (const p of state.providers) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.autoDetected ? `${p.name} (Auto-detect)` : `${p.name} (Manual)`;
    select.appendChild(opt);
  }
  if (current) select.value = current;
  toggleAccountIdField();
}

function statusCell(k) {
  if (k.status === 'Active') {
    return '<span class="pill pill-active">Active</span>';
  }
  if (k.status === 'Rate-Limited') {
    const secs = k.cooldownUntil ? Math.max(0, Math.ceil((k.cooldownUntil - Date.now()) / 1000)) : 0;
    const reason = k.lastError ? escapeHtml(String(k.lastError).slice(0, 90)) : 'Rate-Limited';
    return `<span class="pill pill-ratelimited">Rate-Limited${secs ? ` (${secs}s)` : ''}</span><div class="muted" style="font-size:0.75rem;margin-top:3px;">${reason}</div>`;
  }
  const reason = k.lastError ? escapeHtml(String(k.lastError).slice(0, 90)) : '';
  return `<span class="pill pill-invalid">Invalid</span>${reason ? `<div class="muted" style="font-size:0.75rem;margin-top:3px;">${reason}</div>` : ''}`;
}

function renderKeysTable() {
  const tbody = $('#keys-tbody');
  if (state.keys.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">No API keys added yet. Paste a key above to get started.</td></tr>';
    return;
  }

  tbody.innerHTML = state.keys.map((k) => {
    const testHint = ['openrouter', 'kilo', 'ovhcloud'].includes(k.providerId)
      ? 'Checks access with a short chat request; may use provider quota.'
      : 'Checks provider authentication.';
    return `
    <tr>
      <td><strong>${getProviderName(k.providerId)}</strong></td>
      <td>${escapeHtml(k.label || '')}</td>
      <td><code>${escapeHtml(k.maskedKey)}</code></td>
      <td title="${escapeHtml(k.lastError || '')}">${statusCell(k)}</td>
      <td>
        <input type="checkbox" ${k.enabled ? 'checked' : ''} data-toggle-key="${k.id}" />
      </td>
      <td class="actions-cell">
        <button class="btn btn-secondary btn-sm" data-test-key="${k.id}" title="${testHint}">Test</button>
        <button class="btn btn-danger btn-sm" data-delete-key="${k.id}">Remove</button>
      </td>
    </tr>
  `;
  }).join('');

  tbody.querySelectorAll('[data-toggle-key]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      await api(`/api/keys/${cb.dataset.toggleKey}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: cb.checked })
      });
      await loadState();
    });
  });

  tbody.querySelectorAll('[data-test-key]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Testing...';
      try {
        const res = await api(`/api/keys/${btn.dataset.testKey}/test`, { method: 'POST' });
        showToast(res.ok ? 'Key is Active!' : `Key check: ${res.status} (${res.error || 'failed'})`);
      } catch (err) {
        showToast(err.message);
      } finally {
        await loadState();
      }
    });
  });

  tbody.querySelectorAll('[data-delete-key]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/keys/${btn.dataset.deleteKey}`, { method: 'DELETE' });
      showToast('Key removed.');
      await loadState();
    });
  });
}

function renderModelTestKeys() {
  const select = $('#model-test-key');
  if (!select) return;
  const previous = select.value;
  select.innerHTML = '<option value="">Choose a saved API key...</option>';
  for (const key of state.keys) {
    const option = document.createElement('option');
    option.value = key.id;
    option.textContent = `${getProviderName(key.providerId)} · ${key.label || 'Key'} · ${key.maskedKey || ''}`;
    select.appendChild(option);
  }
  if (state.keys.some((key) => key.id === previous)) select.value = previous;
}

function setModelTestResult(message, kind = '') {
  const output = $('#model-test-result');
  if (!output) return;
  output.textContent = message;
  output.classList.remove('hidden', 'success', 'error');
  if (kind) output.classList.add(kind);
}

$('#model-test-key')?.addEventListener('change', () => {
  modelTestModels = [];
  $('#model-test-model-options').replaceChildren();
  $('#model-test-model').value = '';
  $('#model-test-result').classList.add('hidden');
});

$('#model-test-load')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const keyId = $('#model-test-key').value;
  if (!keyId) return setModelTestResult('Choose a saved API key first.', 'error');
  button.disabled = true;
  button.textContent = 'Loading...';
  try {
    const { models = [] } = await api(`/api/keys/${encodeURIComponent(keyId)}/models`);
    modelTestModels = models;
    const datalist = $('#model-test-model-options');
    datalist.replaceChildren();
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id;
      option.label = `${model.name || model.id}${model.contextWindow ? ` · ${Number(model.contextWindow).toLocaleString()} context` : ''}`;
      datalist.appendChild(option);
    }
    setModelTestResult(models.length
      ? `Loaded ${models.length} chat models. Choose one from the Model ID field.`
      : 'No chat models were returned. You can enter a model ID manually.', 'success');
  } catch (error) {
    setModelTestResult(`Could not load models: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Load Available Models';
  }
});

$('#model-test-add-group')?.addEventListener('click', async () => {
  const key = state.keys.find((item) => item.id === $('#model-test-key').value);
  const modelId = $('#model-test-model').value.trim();
  const group = $('#model-test-group').value;
  if (!key || !modelId) return setModelTestResult('Choose a saved key and model first.', 'error');
  if ((state.groups[group] || []).some((model) => model.providerId === key.providerId && model.modelId === modelId)) {
    return setModelTestResult(`${modelId} is already in ${group}.`, 'error');
  }
  const catalogModel = modelTestModels.find((model) => model.id === modelId);
  try {
    await api(`/api/groups/${encodeURIComponent(group)}/models`, {
      method: 'POST',
      body: JSON.stringify({
        providerId: key.providerId,
        modelId,
        displayName: catalogModel?.name || `${getProviderName(key.providerId)} (${modelId})`,
        ...(catalogModel?.contextWindow ? { contextWindow: catalogModel.contextWindow } : {}),
        ...(catalogModel?.maxInputTokens ? { maxInputTokens: catalogModel.maxInputTokens } : {}),
        ...(catalogModel?.maxOutputTokens ? { maxOutputTokens: catalogModel.maxOutputTokens } : {})
      })
    });
    setModelTestResult(`Added ${modelId} to ${group}. It was appended to the group's failover order; move it up if you want it tried sooner.`, 'success');
    await loadState();
  } catch (error) {
    setModelTestResult(`Could not add model to ${group}: ${error.message}`, 'error');
  }
});

$('#model-test-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const keyId = $('#model-test-key').value;
  const modelId = $('#model-test-model').value.trim();
  const message = $('#model-test-message').value.trim();
  const button = $('#model-test-send');
  if (!keyId || !modelId || !message) return setModelTestResult('Choose a key and model, then enter a test message.', 'error');
  button.disabled = true;
  button.textContent = 'Sending...';
  setModelTestResult('Waiting for the selected model...');
  try {
    const result = await api(`/api/keys/${encodeURIComponent(keyId)}/test-chat`, {
      method: 'POST',
      body: JSON.stringify({ modelId, message })
    });
    const usage = result.usage ? `\n\nUsage: ${JSON.stringify(result.usage)}` : '';
    setModelTestResult(`Success · ${result.provider} / ${result.modelId}\n\n${result.output || '(empty response)'}${usage}`, 'success');
  } catch (error) {
    setModelTestResult(`Model test failed: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Send Test Request';
  }
});

function renderCustomProviders() {
  const sec = $('#custom-providers-section');
  const list = $('#custom-providers-list');
  if (!state.customProviders.length) {
    sec.classList.add('hidden');
    return;
  }
  sec.classList.remove('hidden');
  list.innerHTML = state.customProviders.map((cp) => `
    <span class="chip">
      <strong>${escapeHtml(cp.name)}</strong> · <code>${escapeHtml(cp.modelId)}</code>
      <button class="btn btn-ghost btn-sm" data-delete-cp="${cp.id}">✕</button>
    </span>
  `).join('');

  list.querySelectorAll('[data-delete-cp]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/custom-providers/${btn.dataset.deleteCp}`, { method: 'DELETE' });
      showToast('Custom provider removed.');
      await loadState();
    });
  });
}

function renderGroups() {
  const grid = $('#groups-grid');
  const groupNames = ['OPUS', 'SONNET', 'HAIKU'];

  grid.innerHTML = groupNames.map((gName) => {
    const models = state.groups[gName] || [];
    const desc = state.groupDescriptions[gName] || '';
    // Groq models are stage workers: they never answer chat, they carry out approved plan stages
    // first (this group's workers, then the other groups'), and this group's chat models take over
    // only when every worker fails. Shown in their own list; ↑/↓ move within the same list.
    const isWorker = (m) => m.providerId === 'groq';
    const renderItem = (m, idx, pos, list) => {
      const ready = hasActiveKey(m.providerId);
      const prev = pos > 0 ? list[pos - 1].idx : -1;
      const next = pos < list.length - 1 ? list[pos + 1].idx : -1;
      return `
        <div class="group-model-item ${m.enabled === false ? 'disabled' : ''}">
          <div class="group-model-meta">
            <span class="group-model-name">${pos + 1}. ${escapeHtml(m.displayName)}</span>
            <span class="group-model-sub">
              ${escapeHtml(getProviderName(m.providerId))} · <code>${escapeHtml(m.modelId)}</code> ·
              ${ready ? '<span style="color:#86efac">Key Ready</span>' : '<span style="color:#8b98a9">No Key</span>'}
            </span>
            ${isWorker(m) ? '' : `<label class="group-model-context">Context window override
              <input type="number" min="1" max="10000000" step="1024" placeholder="Auto" value="${m.contextWindow ? escapeHtml(m.contextWindow) : ''}" data-context-limit="${gName}:${idx}" />
              <span>tokens; blank uses provider catalog</span>
            </label>`}
          </div>
          <div class="group-model-controls">
            <button class="btn btn-ghost btn-sm" data-swap="${gName}:${idx}:${prev}" ${prev < 0 ? 'disabled' : ''}>↑</button>
            <button class="btn btn-ghost btn-sm" data-swap="${gName}:${idx}:${next}" ${next < 0 ? 'disabled' : ''}>↓</button>
            <button class="btn btn-ghost btn-sm" data-toggle-model="${gName}:${idx}">${m.enabled === false ? 'Off' : 'On'}</button>
            <select class="group-move" data-move-model="${gName}:${escapeHtml(m.id || '')}" title="Move this model to another plan" aria-label="Move ${escapeHtml(m.displayName)} to another plan">
              <option value="">Move to…</option>
              ${groupNames.filter((g) => g !== gName).map((g) => `<option value="${g}">${g}</option>`).join('')}
            </select>
            <button class="btn btn-danger btn-sm" data-remove-model="${gName}:${escapeHtml(m.id || '')}" title="Remove this model from ${gName} completely" aria-label="Remove ${escapeHtml(m.displayName)}">Remove</button>
          </div>
        </div>
      `;
    };
    const indexed = models.map((m, idx) => ({ m, idx }));
    const workers = indexed.filter(({ m }) => isWorker(m));
    const chats = indexed.filter(({ m }) => !isWorker(m));
    const itemsHtml =
      `<div class="group-section-title">Plan stage workers (Groq)</div>
       <p class="muted group-section-note">Carry out approved plan stages, top to bottom. Never used for chat. If all fail, the chat models below take over the stage.</p>` +
      (workers.length ? workers.map((w, pos) => renderItem(w.m, w.idx, pos, workers)).join('') : '<p class="muted group-section-note">No Groq workers in this group.</p>') +
      `<div class="group-section-title">Chat models</div>` +
      chats.map((c, pos) => renderItem(c.m, c.idx, pos, chats)).join('');

    return `
      <div class="card">
        <div class="card-header">
          <div>
            <h2>${gName}</h2>
            <p class="muted">${escapeHtml(desc)}</p>
          </div>
          <span class="pill pill-muted">${models.filter((m) => m.enabled !== false && m.providerId !== 'groq' && hasActiveKey(m.providerId)).length} chat · ${models.filter((m) => m.enabled !== false && m.providerId === 'groq' && hasActiveKey(m.providerId)).length} workers ready</span>
        </div>
        <div class="group-model-list">${itemsHtml}</div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('[data-swap]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gName, aStr, bStr] = btn.dataset.swap.split(':');
      const a = Number(aStr);
      const b = Number(bStr);
      if (b < 0) return;
      const list = [...state.groups[gName]];
      [list[a], list[b]] = [list[b], list[a]];
      await api(`/api/groups/${gName}`, {
        method: 'PUT',
        body: JSON.stringify({ models: list })
      });
      await loadState();
    });
  });

  grid.querySelectorAll('[data-toggle-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gName, idxStr] = btn.dataset.toggleModel.split(':');
      const idx = Number(idxStr);
      const list = state.groups[gName].map((m, i) =>
        i === idx ? { ...m, enabled: m.enabled === false } : m
      );
      await api(`/api/groups/${gName}`, {
        method: 'PUT',
        body: JSON.stringify({ models: list })
      });
      await loadState();
    });
  });

  // Move a model to another plan (group): it keeps its settings and goes to the end of that plan's list.
  grid.querySelectorAll('[data-move-model]').forEach((select) => {
    select.addEventListener('change', async () => {
      const to = select.value;
      if (!to) return;
      const [gName, ...rest] = select.dataset.moveModel.split(':');
      const id = rest.join(':');
      const model = (state.groups[gName] || []).find((m) => m.id === id);
      select.disabled = true;
      try {
        const r = await api(`/api/groups/${gName}/models/${encodeURIComponent(id)}/move`, { method: 'POST', body: JSON.stringify({ to }) });
        showToast(r.duplicate
          ? `${model?.displayName || 'The model'} was already in ${to}, so it was only removed from ${gName}.`
          : `${model?.displayName || 'The model'} moved from ${gName} to ${to}.`);
      } catch (err) {
        showToast(err.message);
      }
      await loadState();
    });
  });

  // Remove a model from a plan completely (asks first).
  grid.querySelectorAll('[data-remove-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gName, ...rest] = btn.dataset.removeModel.split(':');
      const id = rest.join(':');
      const model = (state.groups[gName] || []).find((m) => m.id === id);
      if (!confirm(`Remove "${model?.displayName || id}" from ${gName} completely?\n\nIt will no longer be used for ${gName} requests. You can add it back later with "Test a Model" → "Add Model to Group" (or "Reset Default Chains", which resets every group).`)) return;
      btn.disabled = true;
      try {
        await api(`/api/groups/${gName}/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast(`${model?.displayName || 'The model'} was removed from ${gName}.`);
      } catch (err) {
        showToast(err.message);
      }
      await loadState();
    });
  });

  grid.querySelectorAll('[data-context-limit]').forEach((input) => {
    input.addEventListener('change', async () => {
      const [gName, idxStr] = input.dataset.contextLimit.split(':');
      const idx = Number(idxStr);
      const value = input.value.trim();
      const list = state.groups[gName].map((model, i) => {
        if (i !== idx) return model;
        const updated = { ...model };
        if (value) updated.contextWindow = Number(value);
        else delete updated.contextWindow;
        return updated;
      });
      try {
        await api(`/api/groups/${gName}`, { method: 'PUT', body: JSON.stringify({ models: list }) });
        showToast(value ? 'Context window override saved.' : 'Using provider context metadata.');
        await loadState();
      } catch (err) {
        showToast(err.message);
        await loadState();
      }
    });
  });
}

// Image models: every image (uploads, Claude Desktop images, website screenshots, inspect_image) is
// turned into a text description by the first of these that works, top to bottom.
function renderVision() {
  const box = $('#vision-card');
  if (!box) return;
  const models = state.vision || [];
  const readyCount = models.filter((m) => m.enabled !== false && hasActiveKey(m.providerId)).length;
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2>IMAGE MODELS</h2>
          <p class="muted">Every image — Kairo uploads, images sent from Claude Desktop, website screenshots and inspect_image — is turned into a detailed text description by the first model here that works, top to bottom. A second model (the next one that works) then checks that description against the image and corrects it. Models without an active key are skipped.</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="pill pill-muted" style="white-space:nowrap">${readyCount} ready</span>
          <button class="btn btn-ghost btn-sm" id="reset-vision-btn" style="white-space:nowrap">Reset Default Order</button>
        </div>
      </div>
      <div class="group-model-list">
        ${models.map((m, idx) => {
          const ready = hasActiveKey(m.providerId);
          return `
          <div class="group-model-item ${m.enabled === false ? 'disabled' : ''}">
            <div class="group-model-meta">
              <span class="group-model-name">${idx + 1}. ${escapeHtml(m.displayName || m.modelId)}</span>
              <span class="group-model-sub">
                ${escapeHtml(getProviderName(m.providerId))} · <code>${escapeHtml(m.modelId)}</code> ·
                ${ready ? '<span style="color:#86efac">Key Ready</span>' : '<span style="color:#8b98a9">No Key</span>'}
              </span>
            </div>
            <div class="group-model-controls">
              <button class="btn btn-ghost btn-sm" data-vision-swap="${idx}:${idx - 1}" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn btn-ghost btn-sm" data-vision-swap="${idx}:${idx + 1}" ${idx === models.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="btn btn-ghost btn-sm" data-vision-toggle="${idx}">${m.enabled === false ? 'Off' : 'On'}</button>
            </div>
          </div>`;
        }).join('') || '<p class="muted">No image models.</p>'}
      </div>
    </div>`;
  const save = async (list) => {
    try { await api('/api/vision', { method: 'PUT', body: JSON.stringify({ models: list }) }); }
    catch (err) { showToast(err.message); }
    await loadState();
  };
  box.querySelectorAll('[data-vision-swap]').forEach((btn) => btn.addEventListener('click', () => {
    const [a, b] = btn.dataset.visionSwap.split(':').map(Number);
    if (b < 0 || b >= models.length) return;
    const list = [...models];
    [list[a], list[b]] = [list[b], list[a]];
    save(list);
  }));
  box.querySelectorAll('[data-vision-toggle]').forEach((btn) => btn.addEventListener('click', () => {
    const idx = Number(btn.dataset.visionToggle);
    save(models.map((m, i) => (i === idx ? { ...m, enabled: m.enabled === false } : m)));
  }));
  $('#reset-vision-btn')?.addEventListener('click', async () => {
    if (!confirm('Reset the image models to the default order?')) return;
    await api('/api/vision/reset', { method: 'POST' });
    showToast('Image models reset to default order');
    await loadState();
  });
}

function toggleAccountIdField() {
  const providerId = $('#provider-select').value;
  const field = $('#account-id-field');
  if (!field) return;
  const provider = state.providers.find((p) => p.id === providerId);
  const label = provider?.accountIdLabel;
  field.style.display = label ? '' : 'none';
  if (label) {
    const labelEl = field.querySelector('label');
    if (labelEl) labelEl.textContent = label;
    const input = $('#account-id-input');
    if (input) input.placeholder = provider.requiresAccountId ? '32-char Account ID' : 'Leave empty to use the default endpoint';
  }
}

$('#provider-select').addEventListener('change', toggleAccountIdField);

// Prefix auto-detection on paste/input
$('#api-key-input').addEventListener('input', async (e) => {
  const val = e.target.value.trim();
  const hint = $('#detect-hint');
  if (!val) {
    hint.textContent = 'Waiting for key paste...';
    hint.classList.remove('detected');
    return;
  }

  const { providerId } = await api('/api/detect-prefix', {
    method: 'POST',
    body: JSON.stringify({ apiKey: val })
  });

  if (providerId) {
    $('#provider-select').value = providerId;
    toggleAccountIdField();
    hint.textContent = `Auto-detected: ${getProviderName(providerId)}`;
    hint.classList.add('detected');
  } else {
    hint.textContent = 'No known prefix — please pick provider manually (e.g. Mistral, Codestral, SambaNova).';
    hint.classList.remove('detected');
  }
});

$('#add-key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const apiKey = $('#api-key-input').value.trim();
  const providerId = $('#provider-select').value;
  const label = $('#key-label-input').value.trim();
  const accountId = ($('#account-id-input')?.value || '').trim();

  try {
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ apiKey, providerId, label, accountId })
    });
    $('#api-key-input').value = '';
    $('#key-label-input').value = '';
    if ($('#account-id-input')) $('#account-id-input').value = '';
    toggleAccountIdField();
    $('#detect-hint').textContent = 'Waiting for key paste...';
    $('#detect-hint').classList.remove('detected');
    showToast('API key added!');
    await loadState();
  } catch (err) {
    showToast(err.message);
  }
});

$('#refresh-keys-btn').addEventListener('click', loadState);

$('#reset-groups-btn').addEventListener('click', async () => {
  await api('/api/groups/reset', { method: 'POST' });
  showToast('Groups reset to defaults.');
  await loadState();
});

// Custom Provider Modal
const modal = $('#custom-provider-modal');
const closeModal = () => modal.classList.add('hidden');
$('#open-custom-provider-btn').addEventListener('click', () => modal.classList.remove('hidden'));
$('#close-custom-provider-btn').addEventListener('click', closeModal);
$('#cancel-custom-provider-btn').addEventListener('click', closeModal);

$('#custom-provider-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/custom-providers', {
      method: 'POST',
      body: JSON.stringify({
        name: $('#cp-name').value.trim(),
        baseUrl: $('#cp-url').value.trim(),
        modelId: $('#cp-model').value.trim(),
        apiKey: $('#cp-key').value.trim(),
        targetGroup: $('#cp-group').value
      })
    });
    e.target.reset();
    closeModal();
    showToast('Custom provider saved!');
    await loadState();
  } catch (err) {
    showToast(err.message);
  }
});

// Client Configs & One-Click Auto-Configure
async function loadClientConfigs() {
  const cfg = await api('/api/client-configs');
  $('#opencode-path').textContent = cfg.paths.opencodePath;
  $('#claude-path').textContent = cfg.paths.claudeDesktopPath;
  $('#opencode-snippet').textContent = JSON.stringify(cfg.opencodeConfig, null, 2);
  $('#claude-snippet').textContent = JSON.stringify(cfg.claudeDesktopConfig, null, 2);
  $('#antigravity-snippet').textContent = JSON.stringify(cfg.antigravityConfig, null, 2);
}

$('#auto-opencode-btn').addEventListener('click', async () => {
  try {
    const res = await api('/api/configure-client', {
      method: 'POST',
      body: JSON.stringify({ target: 'opencode' })
    });
    showToast(res.message);
  } catch (err) {
    showToast(err.message);
  }
});

$('#auto-claude-btn').addEventListener('click', async () => {
  try {
    const res = await api('/api/configure-client', {
      method: 'POST',
      body: JSON.stringify({ target: 'claude-desktop' })
    });
    showToast(res.message);
  } catch (err) {
    showToast(err.message);
  }
});

document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const text = $(`#${btn.dataset.target}`).textContent;
    await navigator.clipboard.writeText(text);
    showToast('Copied to clipboard!');
  });
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

loadState();
loadClientConfigs();

// Usage tab: tokens used today (no remaining-quota guesses).
const fmtTokens = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
};
function usageBar(value, max) {
  const pct = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return `<div class="usage-bar"><i style="width:${pct}%"></i></div>`;
}
async function loadUsage() {
  let u;
  try { u = await api('/api/usage'); } catch (e) { $('#usage-totals').innerHTML = `<p class="muted">Could not load usage: ${escapeHtml(e.message)}</p>`; return; }
  const t = u.totals || { prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 };
  const est = t.total ? Math.round((t.estimated / t.total) * 100) : 0;
  $('#usage-totals').innerHTML = [
    ['Total', fmtTokens(t.total)], ['Input', fmtTokens(t.prompt)], ['Output', fmtTokens(t.completion)], ['Requests', String(t.requests)], ['Estimated', `${est}%`],
  ].map(([k, v]) => `<div class="usage-stat"><span>${k}</span><strong>${v}</strong></div>`).join('') + `<small class="muted usage-date">${escapeHtml(u.date || '')} · updated ${new Date(u.updatedAt || Date.now()).toLocaleTimeString()}</small>`;
  const tiers = (u.tiers || []).filter((x) => x.usedToday > 0 || x.providers.length);
  const tierMax = Math.max(0, ...tiers.map((x) => x.usedToday));
  $('#usage-tiers').innerHTML = tiers.length ? tiers.map((x) => `<div class="usage-line"><div><strong>${escapeHtml(x.group)}</strong><small class="muted">${x.providers.map(escapeHtml).join(', ') || 'no providers'}</small></div><span>${fmtTokens(x.usedToday)}</span></div>${usageBar(x.usedToday, tierMax)}`).join('') : '<p class="muted">No groups configured.</p>';
  const models = u.models || [];
  const modelMax = Math.max(0, ...models.map((m) => m.tokens));
  $('#usage-models').innerHTML = models.length ? models.map((m) => `<div class="usage-line"><div><strong>${escapeHtml(m.modelId)}</strong><small class="muted">${escapeHtml(m.provider)}</small></div><span>${fmtTokens(m.tokens)}</span></div>${usageBar(m.tokens, modelMax)}`).join('') : '<p class="muted">Nothing used yet today.</p>';
  const usedBy = u.usedBy || [];
  $('#usage-providers').innerHTML = usedBy.length ? usedBy.map((p) => `<details class="usage-provider"><summary><strong>${escapeHtml(p.name)}</strong><span>${fmtTokens(p.total)} · ${p.requests} req</span></summary>${p.keys.map((k) => `<div class="usage-line sub"><div><strong>${escapeHtml(k.label || (k.keyId ? `key ${k.keyId.slice(0, 8)}` : 'default'))}${k.removed ? ' <em class="muted usage-removed">(removed)</em>' : ''}</strong><small class="muted">↑ ${fmtTokens(k.prompt)} · ↓ ${fmtTokens(k.completion)} · ${k.requests} req${k.estimated ? ` · ≈${fmtTokens(k.estimated)} estimated` : ''}</small></div><span>${fmtTokens(k.total)}</span></div>`).join('')}</details>`).join('') : '<p class="muted">No provider calls yet today.</p>';
}
$('#refresh-usage-btn')?.addEventListener('click', loadUsage);

// Voice input: model download, status and a record button (handy for testing and for copying text
// into apps without a mic button, such as Claude Desktop).
const voice = { status: null, timer: null, poll: null, startedAt: 0 };
function renderVoice() {
  const st = voice.status;
  const pill = $('#voice-pill'); const detail = $('#voice-detail');
  if (!pill || !st) return;
  const dl = st.download || {};
  const recording = st.recording?.active;
  let label; let text;
  const basic = st.using === 'windows';
  const upgrade = !st.engine?.ok ? 'For much better accuracy run npm install in the gateway folder, restart the gateway, then download the Parakeet model here.' : 'For much better accuracy, download the Parakeet model (480 MB, once).';
  if (dl.active) { label = dl.phase === 'unpacking' ? 'Unpacking…' : `Downloading ${Math.floor((dl.received / dl.total) * 100)}%`; text = `${(dl.received / 1e6).toFixed(0)} of ${(dl.total / 1e6).toFixed(0)} MB.${basic ? ' Windows speech recognition works meanwhile.' : ' You can keep using the gateway meanwhile.'}`; }
  else if (recording) { label = 'Recording'; text = 'Listening… press Stop when you finish speaking.'; }
  else if (basic && st.recorder) { label = 'Ready (Windows speech)'; text = `Using the speech recognition built into Windows for now: offline, but less accurate and without punctuation. ${dl.error ? `Last Parakeet download failed: ${dl.error}. ` : ''}${upgrade}`; }
  else if (!st.engine?.ok) { label = 'Engine missing'; text = 'The speech engine is not installed. Run npm install in the gateway folder, then restart the gateway.'; }
  else if (dl.active) { label = dl.phase === 'unpacking' ? 'Unpacking…' : `Downloading ${Math.floor((dl.received / dl.total) * 100)}%`; text = `${(dl.received / 1e6).toFixed(0)} of ${(dl.total / 1e6).toFixed(0)} MB. You can keep using the gateway meanwhile.`; }
  else if (!st.modelPresent) { label = 'Not installed'; text = dl.error ? `Last download failed: ${dl.error}` : 'Download the speech model once (480 MB; about 510 MB on disk, ~1 GB of memory while loaded).'; }
  else if (!st.recorder) { label = 'No recorder'; text = 'No audio recorder was found on this computer.'; }
  else if (recording) { label = 'Recording'; text = 'Listening… press Stop when you finish speaking.'; }
  else { label = 'Ready'; text = st.loaded ? 'Model loaded.' : 'Model installed. It loads on first use (a few seconds) and unloads after 10 idle minutes.'; }
  pill.textContent = label;
  detail.textContent = text;
  $('#voice-download').hidden = !st.engine?.ok || st.modelPresent || dl.active;
  $('#voice-record').hidden = !st.ready;
  $('#voice-record').textContent = recording ? `■ Stop (${Math.round((Date.now() - voice.startedAt) / 1000)}s)` : '🎤 Record';
  $('#voice-cancel').hidden = !recording;
}
async function refreshVoice() {
  try { voice.status = await api('/api/stt/status'); } catch { return; }
  if (voice.status.recording?.active && !voice.startedAt) voice.startedAt = voice.status.recording.startedAt;
  renderVoice();
  clearTimeout(voice.poll);
  if (voice.status.download?.active) voice.poll = setTimeout(refreshVoice, 1000);
}
$('#voice-download')?.addEventListener('click', async () => {
  try { await api('/api/stt/setup', { method: 'POST' }); showToast('Downloading the speech model…'); }
  catch (err) { showToast(err.message); }
  refreshVoice();
});
$('#voice-record')?.addEventListener('click', async () => {
  const btn = $('#voice-record'); const out = $('#voice-result');
  if (voice.status?.recording?.active) {
    clearInterval(voice.timer); btn.disabled = true; btn.textContent = 'Transcribing…';
    try {
      const r = await api('/api/stt/stop', { method: 'POST' });
      out.textContent = r.text || r.note || '(nothing recognised)';
      out.classList.remove('hidden'); $('#voice-copy').hidden = !r.text;
      if (r.text) showToast(`Transcribed ${r.seconds?.toFixed(1)} s of speech in ${(r.ms / 1000).toFixed(1)} s${r.engine === 'windows' ? ' (Windows speech)' : ''}`);
    } catch (err) { showToast(err.message); }
    btn.disabled = false; voice.startedAt = 0; refreshVoice();
    return;
  }
  btn.disabled = true;
  try {
    await api('/api/stt/start', { method: 'POST' });
    voice.startedAt = Date.now();
    voice.timer = setInterval(renderVoice, 1000);
  } catch (err) { showToast(err.message); }
  btn.disabled = false; refreshVoice();
});
$('#voice-cancel')?.addEventListener('click', async () => {
  clearInterval(voice.timer); voice.startedAt = 0;
  try { await api('/api/stt/cancel', { method: 'POST' }); } catch { /* already stopped */ }
  refreshVoice();
});
$('#voice-copy')?.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#voice-result').textContent); showToast('Copied'); }
  catch { showToast('Select the text and copy it'); }
});
refreshVoice();

// Supabase for Claude Desktop: sign-in, project, folder and "allow changes without asking".
// The sign-ins are shared with Kairo; Claude Desktop's choice is its own (data/supabase.json).
const sb = { state: null, projects: [], loginPoll: null };
const sbApi = (path, opts) => api(`/api/supabase${path}`, opts);
function sbSay(text, ok = true) {
  const out = $('#sb-result');
  if (!out) return;
  out.textContent = text; out.classList.remove('hidden');
  out.style.color = ok ? '' : 'var(--red)';
}
function sbRender() {
  const st = sb.state; if (!st || !$('#sb-card')) return;
  const s = st.settings || {};
  const conns = st.connections || [];
  const connSel = $('#sb-conn');
  connSel.innerHTML = conns.length
    ? `<option value="">Choose a sign-in…</option>${conns.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.label || c.id)}${c.kind === 'token' && !/token/i.test(c.label || '') ? ' (token)' : ''}</option>`).join('')}`
    : '<option value="">Not signed in</option>';
  connSel.value = conns.some((c) => c.id === s.connectionId) ? s.connectionId : '';
  $('#sb-remove').hidden = !connSel.value;
  const projSel = $('#sb-project');
  const list = sb.projects.slice();
  if (s.project && !list.some((p) => p.ref === s.project.ref)) list.unshift({ ref: s.project.ref, name: s.project.name });
  projSel.disabled = !connSel.value;
  projSel.innerHTML = !connSel.value ? '<option value="">Sign in first</option>'
    : `<option value="">${list.length ? 'Choose a project…' : 'No projects loaded (press ↻)'}</option>${list.map((p) => `<option value="${escapeHtml(p.ref)}">${escapeHtml(p.name || p.ref)}${p.status && p.status !== 'ACTIVE_HEALTHY' ? ` (${escapeHtml(String(p.status).toLowerCase().replace(/_/g, ' '))})` : ''}</option>`).join('')}`;
  projSel.value = s.project?.ref || '';
  $('#sb-test').disabled = !s.project;
  $('#sb-auto').disabled = !s.project;
  $('#sb-auto').checked = !!s.autoAllow;
  if (document.activeElement !== $('#sb-folder')) $('#sb-folder').value = s.folder || '';
  const pill = $('#sb-pill');
  pill.textContent = !conns.length ? 'Not signed in' : !s.project ? 'Pick a project' : `${s.project.name}${st.mode && st.mode !== 'build' ? ` · ${st.mode} mode (read-only)` : ''}`;
  pill.className = `pill ${s.project ? 'pill-active' : 'pill-muted'}`;
}
async function sbLoadProjects() {
  const id = sb.state?.settings?.connectionId;
  sb.projects = [];
  if (!id || !(sb.state.connections || []).some((c) => c.id === id)) return;
  try { sb.projects = (await sbApi(`/projects?connection=${encodeURIComponent(id)}`)).projects || []; }
  catch (err) { sbSay(`Could not load projects: ${err.message}`, false); }
}
async function sbRefresh(withProjects = true) {
  try { sb.state = await sbApi('/claude'); } catch { return; }
  if (withProjects) await sbLoadProjects();
  sbRender();
  if ($('#sb-changes-box')?.open) sbLoadChanges();
}
async function sbSave(patch, toast) {
  try { sb.state.settings = (await sbApi('/claude', { method: 'PUT', body: JSON.stringify(patch) })).settings; if (toast) showToast(toast); }
  catch (err) { showToast(err.message); }
  sbRender();
}
$('#sb-conn')?.addEventListener('change', async (e) => {
  await sbSave({ connectionId: e.target.value });
  await sbLoadProjects(); sbRender();
});
$('#sb-project')?.addEventListener('change', async (e) => {
  const p = sb.projects.find((x) => x.ref === e.target.value);
  await sbSave({ project: p ? { ref: p.ref, name: p.name } : null }, p ? `Claude Desktop now uses "${p.name}"` : undefined);
  $('#sb-result').classList.add('hidden');
  if ($('#sb-changes-box')?.open) sbLoadChanges();
});
$('#sb-refresh')?.addEventListener('click', () => sbRefresh(true));
$('#sb-auto')?.addEventListener('change', (e) => sbSave({ autoAllow: e.target.checked }, e.target.checked ? 'Changes run without asking (risky ones still ask)' : 'Claude asks before every change'));
$('#sb-folder-save')?.addEventListener('click', () => sbSave({ folder: $('#sb-folder').value }, $('#sb-folder').value.trim() ? 'Project folder saved' : 'Project folder cleared'));
$('#sb-login')?.addEventListener('click', async () => {
  try {
    const before = new Set((sb.state?.connections || []).map((c) => c.id));
    const r = await sbApi('/login', { method: 'POST' });
    window.open(r.url, '_blank', 'noopener');
    sbSay('Finish signing in in the browser tab that opened, then come back here.');
    clearInterval(sb.loginPoll);
    const started = Date.now();
    sb.loginPoll = setInterval(async () => {
      if (Date.now() - started > 5 * 60 * 1000) { clearInterval(sb.loginPoll); return; }
      let st; try { st = await sbApi('/claude'); } catch { return; }
      const added = (st.connections || []).find((c) => !before.has(c.id));
      if (!added) return;
      clearInterval(sb.loginPoll);
      sb.state = st;
      await sbSave({ connectionId: added.id });
      await sbLoadProjects(); sbRender();
      sbSay(`Signed in as ${added.label || 'Supabase'}. Now pick a project.`);
    }, 2000);
  } catch (err) { sbSay(err.message, false); }
});
$('#sb-token-save')?.addEventListener('click', async () => {
  const input = $('#sb-token');
  const token = input.value.trim();
  if (!token) { showToast('Paste the token first'); return; }
  try {
    const r = await sbApi('/token', { method: 'POST', body: JSON.stringify({ token }) });
    input.value = '';
    sb.state = await sbApi('/claude');
    await sbSave({ connectionId: r.connection.id }, 'Token saved');
    await sbLoadProjects(); sbRender();
  } catch (err) { input.value = ''; sbSay(err.message, false); }
});
$('#sb-remove')?.addEventListener('click', async () => {
  const id = $('#sb-conn').value;
  if (!id || !confirm('Forget this Supabase sign-in on this computer? Kairo workspaces that use it will need to sign in again.')) return;
  try { await sbApi(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }); showToast('Sign-in removed'); } catch (err) { showToast(err.message); }
  sbRefresh(true);
});
$('#sb-test')?.addEventListener('click', async () => {
  const btn = $('#sb-test'); btn.disabled = true; btn.textContent = 'Testing…';
  try { sbSay((await sbApi('/claude/test', { method: 'POST' })).text); } catch (err) { sbSay(err.message, false); }
  btn.disabled = false; btn.textContent = 'Test connection';
});
async function sbLoadChanges() {
  const box = $('#sb-changes');
  if (!sb.state?.settings?.project) { box.textContent = 'Pick a project first.'; return; }
  try {
    const r = await sbApi('/claude/changes');
    if (!r.changes.length) { box.textContent = 'No changes made through Claude Desktop yet.'; return; }
    box.innerHTML = r.changes.map((c) => `<div class="sb-change"><div><strong>${escapeHtml(c.title)}</strong><small class="muted">${escapeHtml(new Date(c.at).toLocaleString())} · ${escapeHtml(c.id)}${c.undoOf ? ` · undo of ${escapeHtml(c.undoOf)}` : ''}${c.undoneBy ? ' · undone' : ''}${c.migrationFile ? ` · ${escapeHtml(c.migrationFile)}` : ''}</small>${c.lines.length ? `<pre class="sb-lines">${escapeHtml(c.lines.slice(0, 8).join('\n'))}</pre>` : ''}</div>${c.undoable && !c.undoneBy ? `<button class="btn btn-secondary btn-sm" data-sb-undo="${escapeHtml(c.id)}">Undo</button>` : ''}</div>`).join('');
  } catch (err) { box.textContent = err.message; }
}
$('#sb-changes-box')?.addEventListener('toggle', (e) => { if (e.target.open) sbLoadChanges(); });
$('#sb-changes')?.addEventListener('click', async (e) => {
  const id = e.target.closest('[data-sb-undo]')?.dataset.sbUndo; if (!id) return;
  e.target.disabled = true;
  try {
    const p = await sbApi('/claude/undo', { method: 'POST', body: JSON.stringify({ id, preview: true }) });
    const conflicts = p.conflicts || [];
    const msg = `Undo "${p.title}"?\n\n${p.steps.slice(0, 15).map((s, i) => `${i + 1}. ${s}`).join('\n')}${conflicts.length ? `\n\n⚠ Changed since: ${conflicts.join('; ')}\nUndoing overwrites those later changes.` : ''}`;
    if (!confirm(msg)) { e.target.disabled = false; return; }
    const r = await sbApi('/claude/undo', { method: 'POST', body: JSON.stringify({ id, force: conflicts.length > 0 }) });
    sbSay(r.output); showToast('Change undone');
  } catch (err) { sbSay(err.message, false); }
  sbLoadChanges();
});
sbRefresh(true);
