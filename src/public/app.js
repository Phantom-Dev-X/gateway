let state = {
  providers: [],
  customProviders: [],
  keys: [],
  groups: {},
  groupDescriptions: {}
};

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
  renderCustomProviders();
  renderGroups();
}

$('#mode-toggle-btn')?.addEventListener('click', async () => {
  const next = state.mode === 'build' ? 'plan' : 'build';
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

  tbody.innerHTML = state.keys.map((k) => `
    <tr>
      <td><strong>${getProviderName(k.providerId)}</strong></td>
      <td>${escapeHtml(k.label || '')}</td>
      <td><code>${escapeHtml(k.maskedKey)}</code></td>
      <td title="${escapeHtml(k.lastError || '')}">${statusCell(k)}</td>
      <td>
        <input type="checkbox" ${k.enabled ? 'checked' : ''} data-toggle-key="${k.id}" />
      </td>
      <td class="actions-cell">
        <button class="btn btn-secondary btn-sm" data-test-key="${k.id}">Test</button>
        <button class="btn btn-danger btn-sm" data-delete-key="${k.id}">Remove</button>
      </td>
    </tr>
  `).join('');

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
    const itemsHtml = models.map((m, idx) => {
      const ready = hasActiveKey(m.providerId);
      return `
        <div class="group-model-item ${m.enabled === false ? 'disabled' : ''}">
          <div class="group-model-meta">
            <span class="group-model-name">${idx + 1}. ${escapeHtml(m.displayName)}</span>
            <span class="group-model-sub">
              ${escapeHtml(getProviderName(m.providerId))} · <code>${escapeHtml(m.modelId)}</code> ·
              ${ready ? '<span style="color:#86efac">Key Ready</span>' : '<span style="color:#8b98a9">No Key</span>'}
            </span>
          </div>
          <div class="group-model-controls">
            <button class="btn btn-ghost btn-sm" data-move="${gName}:${idx}:-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button class="btn btn-ghost btn-sm" data-move="${gName}:${idx}:1" ${idx === models.length - 1 ? 'disabled' : ''}>↓</button>
            <button class="btn btn-ghost btn-sm" data-toggle-model="${gName}:${idx}">${m.enabled === false ? 'Off' : 'On'}</button>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="card">
        <div class="card-header">
          <div>
            <h2>${gName}</h2>
            <p class="muted">${escapeHtml(desc)}</p>
          </div>
          <span class="pill pill-muted">${models.filter((m) => m.enabled !== false && hasActiveKey(m.providerId)).length} ready</span>
        </div>
        <div class="group-model-list">${itemsHtml}</div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('[data-move]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [gName, idxStr, dirStr] = btn.dataset.move.split(':');
      const idx = Number(idxStr);
      const dir = Number(dirStr);
      const list = [...state.groups[gName]];
      const [item] = list.splice(idx, 1);
      list.splice(idx + dir, 0, item);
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
}

function toggleAccountIdField() {
  const providerId = $('#provider-select').value;
  const field = $('#account-id-field');
  if (field) {
    field.style.display = providerId === 'cloudflare' ? '' : 'none';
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
