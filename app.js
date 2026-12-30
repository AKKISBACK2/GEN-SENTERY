/* GenDrop — demo generator with admin-controlled stock.
   All state lives on the small Node API in server.js. */

(function () {
  'use strict';

  const API_BASE = (location.protocol === 'file:' || /^(127\.0\.0\.1|localhost)$/.test(location.hostname))
    ? ''
    : 'port/5000';

  let items = [];
  let usageMap = {};
  let logEntries = [];
  let loaded = false;
  let loadFailed = false;
  let authed = false;
  let adminToken = '';
  let activeFilter = 'All';
  let pending = {};

  /* ---------- helpers ---------- */
  const ICONS = {
    ticket: '<path d="M3 8h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4V8z"/><path d="M14.5 8v1.5M14.5 12v1.5M14.5 16v1.5" stroke-dasharray="1 3"/>',
    key: '<rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="12" cy="11" r="2.4"/><path d="M12 13.4V17"/>',
    layers: '<path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="M3 13l9 5 9-5"/>',
    tag: '<path d="M4 4h7l9 9-7 7-9-9V4z"/><circle cx="8.2" cy="8.2" r="1.4"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M8 3v4M16 3v4M3 11h18"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7.5 10l2.5 2.5-2.5 2.5M13.5 15h3"/>',
    bolt: '<path d="M13 2 4.5 13.5H11l-1 8.5L19.5 10H13V2z"/>'
  };
  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || ICONS.layers) + '</svg>';
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function todayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function getUsage(id) {
    const u = usageMap[id];
    const day = todayKey();
    if (!u || u.day !== day) return { day: day, count: 0, last: 0 };
    return u;
  }
  function fmtTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }


  /* ---------- stock files (.txt / .zip) ---------- */
  function parseCodes(text) {
    const seen = {};
    const out = [];
    String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).forEach(function (line) {
      const code = line.trim();
      if (!code) return;
      if (seen[code]) return;
      seen[code] = 1;
      out.push(code);
    });
    return out.slice(0, 2000);
  }

  function unzipText(buffer) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('This browser cannot unzip files here. Upload a .txt file instead.'));
    }
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let eocd = -1;
    const stop = Math.max(0, buffer.byteLength - 66000);
    for (let i = buffer.byteLength - 22; i >= stop; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return Promise.reject(new Error('That ZIP file is invalid or corrupted.'));
    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const decoder = new TextDecoder('utf-8');
    const jobs = [];
    for (let n = 0; n < count; n++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localOff = view.getUint32(offset + 42, true);
      const entryName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
      offset += 46 + nameLen + extraLen + commentLen;
      if (/\.(txt|csv|text)$/i.test(entryName) === false || /\/$/.test(entryName)) continue;
      if (view.getUint32(localOff, true) !== 0x04034b50) continue;
      const localNameLen = view.getUint16(localOff + 26, true);
      const localExtraLen = view.getUint16(localOff + 28, true);
      const start = localOff + 30 + localNameLen + localExtraLen;
      const data = bytes.subarray(start, start + compSize);
      if (method === 0) {
        jobs.push(Promise.resolve(decoder.decode(data)));
      } else if (method === 8) {
        jobs.push(new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')))
          .arrayBuffer().then(function (buf) { return decoder.decode(new Uint8Array(buf)); }));
      }
    }
    return Promise.all(jobs).then(function (parts) { return parts.join('\n'); });
  }

  function readStockFile(file) {
    const name = String(file.name || '').toLowerCase();
    const isZip = /\.zip$/.test(name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
    const read = isZip
      ? file.arrayBuffer().then(function (buf) { return unzipText(buf); })
      : file.text();
    return read.then(function (text) {
      const codes = parseCodes(text);
      if (!codes.length) throw new Error('No codes found in that file. Make sure each line holds one code.');
      return codes;
    });
  }

  /* ---------- api ---------- */
  function api(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (adminToken) opts.headers['X-Admin-Token'] = adminToken;
    return fetch(API_BASE + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          if (res.status === 401 && authed) expireSession(data.error);
          throw new Error(data.error || 'Request failed');
        }
        return data;
      });
    });
  }

  function applyState(snapshot) {
    if (!snapshot) return;
    if (Array.isArray(snapshot.items)) items = snapshot.items;
    usageMap = snapshot.usage || {};
    logEntries = Array.isArray(snapshot.log) ? snapshot.log : [];
  }

  function refresh() {
    return api('/api/state').then(function (snapshot) {
      applyState(snapshot);
      loadFailed = false;
      loaded = true;
      renderAll();
    }).catch(function () {
      loadFailed = true;
      loaded = true;
      renderAll();
    });
  }

  /* ---------- rules (mirror of server) ---------- */
  function cooldownLeft(item, u, now) {
    const ms = item.cooldown * 1000 - (now - (u.last || 0));
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  }
  function statusOf(item) {
    const u = getUsage(item.id);
    const now = Date.now();
    if (!item.active) return { ok: false, label: 'Unavailable', reason: 'This item is currently unavailable.' };
    if (item.stock <= 0) return { ok: false, label: 'Out of stock', reason: 'This item is out of stock.' };
    if (u.count >= item.daily) return { ok: false, label: 'Daily limit reached', reason: 'You reached the daily limit for this item.' };
    const left = cooldownLeft(item, u, now);
    if (left > 0) return { ok: false, label: 'Ready in ' + left + 's', reason: 'Wait ' + left + 's before generating again.' };
    return { ok: true, label: 'Generate now', reason: '' };
  }

  /* ---------- store rendering ---------- */
  const grid = document.getElementById('grid');
  const filtersEl = document.getElementById('filters');

  function renderFilters() {
    const cats = ['All'].concat(items.map(function (i) { return i.cat; }).filter(function (c, idx, arr) { return arr.indexOf(c) === idx; }));
    if (cats.indexOf(activeFilter) === -1) activeFilter = 'All';
    filtersEl.innerHTML = cats.map(function (c) {
      return '<button class="chip' + (c === activeFilter ? ' is-active' : '') + '" data-filter="' + esc(c) + '" aria-pressed="' + (c === activeFilter) + '">' + esc(c) + '</button>';
    }).join('');
    filtersEl.classList.toggle('is-hidden', !items.length);
  }

  function cardHTML(item) {
    const u = getUsage(item.id);
    const st = statusOf(item);
    return '' +
      '<article class="card" data-id="' + esc(item.id) + '">' +
        '<div class="card-head">' +
          '<span class="icon-tile" aria-hidden="true">' + icon(item.icon) + '</span>' +
          '<div class="card-title">' +
            '<h3>' + esc(item.name) + '</h3>' +
            '<span class="card-cat">' + esc(item.cat) + '</span>' +
          '</div>' +
          '<span class="badge">FREE</span>' +
        '</div>' +
        '<p class="card-desc">' + esc(item.desc) + '</p>' +
        '<div class="stats">' +
          '<div class="stat"><span class="stat-label">Stock</span><span class="stat-value stock' + (item.stock <= 0 ? ' is-empty' : '') + '" data-stock>' + item.stock + '</span></div>' +
          '<div class="stat"><span class="stat-label">Cooldown</span><span class="stat-value" data-cd>' + item.cooldown + 's</span></div>' +
          '<div class="stat"><span class="stat-label">Daily</span><span class="stat-value" data-daily>' + u.count + '/' + item.daily + '</span></div>' +
        '</div>' +
        '<button class="btn btn-primary generate" data-gen' + (st.ok ? '' : ' disabled') + '>' +
          icon('bolt') + '<span data-gen-label>' + esc(st.label) + '</span>' +
        '</button>' +
      '</article>';
  }

  function renderGrid() {
    if (!loaded) {
      grid.innerHTML = '<p class="log-empty">Loading items…</p>';
      return;
    }
    if (loadFailed) {
      grid.innerHTML = '<div class="load-error"><p>Could not reach the server. Make sure the server is running, then try again.</p><button class="btn btn-ghost" data-retry>Try again</button></div>';
      return;
    }
    const list = items.filter(function (i) { return activeFilter === 'All' || i.cat === activeFilter; });
    grid.innerHTML = list.length
      ? list.map(cardHTML).join('')
      : '<p class="log-empty">No items in this category.</p>';
    updateHeroStats();
  }

  function updateHeroStats() {
    const total = items.reduce(function (s, i) { return s + Math.max(0, i.stock); }, 0);
    const available = items.filter(function (i) { return i.active && i.stock > 0; }).length;
    document.getElementById('stat-total').textContent = total;
    document.getElementById('stat-available').textContent = available;
  }

  function refreshCardState(id) {
    const card = grid.querySelector('.card[data-id="' + id + '"]');
    const item = items.find(function (i) { return i.id === id; });
    if (!card || !item) return;
    const u = getUsage(item.id);
    const st = statusOf(item);
    const stockEl = card.querySelector('[data-stock]');
    stockEl.textContent = item.stock;
    stockEl.classList.toggle('is-empty', item.stock <= 0);
    card.querySelector('[data-daily]').textContent = u.count + '/' + item.daily;
    const btn = card.querySelector('[data-gen]');
    if (pending[item.id]) {
      btn.disabled = true;
      card.querySelector('[data-gen-label]').textContent = 'Generating…';
    } else {
      btn.disabled = !st.ok;
      card.querySelector('[data-gen-label]').textContent = st.label;
    }
  }

  function tick() {
    items.forEach(function (item) {
      const card = grid.querySelector('.card[data-id="' + item.id + '"]');
      if (!card || pending[item.id]) return;
      const u = getUsage(item.id);
      const left = cooldownLeft(item, u, Date.now());
      const cdEl = card.querySelector('[data-cd]');
      if (cdEl) cdEl.textContent = (left > 0 ? left : item.cooldown) + 's';
      const st = statusOf(item);
      const btn = card.querySelector('[data-gen]');
      if (btn) {
        btn.disabled = !st.ok;
        card.querySelector('[data-gen-label]').textContent = st.label;
      }
    });
  }

  /* ---------- generate ---------- */
  function generate(id) {
    if (pending[id]) return;
    const item = items.find(function (i) { return i.id === id; });
    if (!item) return;
    const st = statusOf(item);
    if (!st.ok) { toast(st.reason); return; }

    pending[id] = true;
    refreshCardState(id);
    api('/api/generate', { method: 'POST', body: JSON.stringify({ id: id }) }).then(function (data) {
      pending[id] = false;
      applyState(data.state);
      const used = data.usage || getUsage(id);
      refreshCardState(id);
      updateHeroStats();
      if (authed) { renderAdminStats(); renderLog(); }
      openModal(data.item || item, data.code, used);
    }).catch(function (err) {
      pending[id] = false;
      toast(err.message || 'Could not generate');
      refresh();
    });
  }

  /* ---------- modal ---------- */
  const modal = document.getElementById('modal');
  const codeEl = document.getElementById('code-value');
  const metaEl = document.getElementById('modal-meta');
  let lastCode = '';

  function openModal(item, code, u) {
    lastCode = code;
    codeEl.textContent = code;
    metaEl.innerHTML = 'Left <bdi dir="ltr">' + item.stock + '</bdi> · your use <bdi dir="ltr">' + u.count + '/' + item.daily + '</bdi>';
    modal.classList.remove('is-hidden');
    document.getElementById('modal-done').focus();
  }
  function closeModal() {
    modal.classList.add('is-hidden');
    lastCode = '';
  }
  function copyCode() {
    if (!lastCode) return;
    const done = function () { toast('Code copied'); };
    const fail = function () { toast('Copy failed — select the code manually'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(lastCode).then(done).catch(function () { legacyCopy() ? done() : fail(); });
    } else {
      legacyCopy() ? done() : fail();
    }
  }
  function legacyCopy() {
    try {
      const ta = document.createElement('textarea');
      ta.value = lastCode;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  /* ---------- toast ---------- */
  let toastTimer = null;
  const toastEl = document.getElementById('toast');
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { toastEl.classList.remove('is-visible'); }, 2800);
  }

  /* ---------- admin ---------- */
  const gate = document.getElementById('gate');
  const adminPanel = document.getElementById('admin-panel');
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');

  function expireSession(message) {
    authed = false;
    adminToken = '';
    adminPanel.classList.add('is-hidden');
    gate.classList.remove('is-hidden');
    document.getElementById('admin-pass').value = '';
    toast(message || 'Admin session expired. Sign in again.');
  }

  loginForm.addEventListener('submit', function (e) {
    e.preventDefault();
    const passEl = document.getElementById('admin-pass');
    const submitBtn = loginForm.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    api('/api/login', { method: 'POST', body: JSON.stringify({ password: passEl.value }) }).then(function (data) {
      adminToken = data.token || '';
      authed = true;
      gate.classList.add('is-hidden');
      adminPanel.classList.remove('is-hidden');
      loginError.hidden = true;
      loginForm.reset();
      renderAdmin();
    }).catch(function () {
      loginError.hidden = false;
      passEl.focus();
    }).then(function () {
      submitBtn.disabled = false;
    });
  });

  document.getElementById('logout-btn').addEventListener('click', function () {
    authed = false;
    adminToken = '';
    adminPanel.classList.add('is-hidden');
    gate.classList.remove('is-hidden');
    document.getElementById('admin-pass').value = '';
  });

  function renderAdminStats() {
    document.getElementById('a-items').textContent = items.length;
    document.getElementById('a-stock').textContent = items.reduce(function (s, i) { return s + Math.max(0, i.stock); }, 0);
    document.getElementById('a-uses').textContent = items.reduce(function (s, i) { return s + getUsage(i.id).count; }, 0);
  }

  function renderAdminTable() {
    const table = document.getElementById('admin-table');
    if (!items.length) {
      table.innerHTML = '<p class="log-empty">No items yet.</p>';
      return;
    }
    const head = '<div class="trow thead"><span>Item</span><span>Stock</span><span>Cooldown (s)</span><span>Daily limit</span><span>Status</span><span></span></div>';
    const rows = items.map(function (item) {
      const u = getUsage(item.id);
      const poolLabel = item.pooled
        ? 'From file · ' + item.poolCount
        : 'Auto-generated';
      return '' +
        '<div class="trow" data-row="' + esc(item.id) + '">' +
          '<div class="tname">' +
            '<input class="cell-input name-input" data-field="name" maxlength="60" value="' + esc(item.name) + '" aria-label="Item name" />' +
            '<small>' + esc(item.id) + ' · used today <bdi dir="ltr">' + u.count + '</bdi></small>' +
          '</div>' +
          '<label class="cell-wrap" data-label="Stock"><input class="cell-input" type="number" min="0" step="1" inputmode="numeric" data-field="stock" value="' + item.stock + '" aria-label="Stock for ' + esc(item.name) + '" /></label>' +
          '<label class="cell-wrap" data-label="Cooldown (s)"><input class="cell-input" type="number" min="0" step="1" inputmode="numeric" data-field="cooldown" value="' + item.cooldown + '" aria-label="Cooldown for ' + esc(item.name) + '" /></label>' +
          '<label class="cell-wrap" data-label="Daily limit"><input class="cell-input" type="number" min="0" step="1" inputmode="numeric" data-field="daily" value="' + item.daily + '" aria-label="Daily limit for ' + esc(item.name) + '" /></label>' +
          '<label class="switch" data-label="Status"><input type="checkbox" data-field="active"' + (item.active ? ' checked' : '') + ' aria-label="Toggle ' + esc(item.name) + '" /><span></span></label>' +
          '<div class="row-save"><button class="btn btn-ghost btn-sm" data-save>Save</button></div>' +
          '<div class="row-tools">' +
            '<label class="mini-field"><span>Prefix</span><input class="cell-input" data-field="prefix" maxlength="12" dir="ltr" value="' + esc(item.prefix) + '" aria-label="Prefix for ' + esc(item.name) + '" /></label>' +
            '<span class="pool-tag' + (item.pooled ? ' is-on' : '') + '">' + esc(poolLabel) + '</span>' +
            '<label class="file-btn"><input type="file" accept=".txt,.zip,text/plain,application/zip" data-upload hidden /><span data-upload-label>Load from file</span></label>' +
            '<button class="btn btn-danger btn-sm" data-del aria-label="Delete ' + esc(item.name) + '">Delete</button>' +
          '</div>' +
        '</div>';
    }).join('');
    table.innerHTML = head + rows;
  }

  function renderLog() {
    const list = document.getElementById('log-list');
    if (!logEntries.length) {
      list.innerHTML = '<li class="log-empty">No activity yet.</li>';
      return;
    }
    list.innerHTML = logEntries.slice(0, 9).map(function (entry) {
      const labels = {
        generate: 'Code generated from ',
        create: 'Item added: ',
        stock: 'Stock loaded for ',
        delete: 'Item deleted: '
      };
      const label = labels[entry.kind] || 'Manual update on ';
      return '<li><span>' + label + esc(entry.item) + '</span><time datetime="' + new Date(entry.ts).toISOString() + '">' + fmtTime(entry.ts) + '</time></li>';
    }).join('');
  }

  function renderAdmin() {
    renderAdminStats();
    renderAdminTable();
    renderLog();
  }

  function saveRow(id, payload, message) {
    return api('/api/items/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify(payload) }).then(function (data) {
      applyState(data.state);
      renderAdmin();
      renderGrid();
      toast(message);
    }).catch(function (err) {
      toast(err.message || 'Could not save');
      refresh();
    });
  }

  const delArmed = { id: '', timer: null };
  function handleDelete(btn) {
    const row = btn.closest('[data-row]');
    const id = row.getAttribute('data-row');
    const item = items.find(function (i) { return i.id === id; });
    if (!item) return;
    if (delArmed.id !== id) {
      delArmed.id = id;
      window.clearTimeout(delArmed.timer);
      btn.textContent = 'Confirm delete';
      btn.classList.add('is-armed');
      delArmed.timer = window.setTimeout(function () {
        delArmed.id = '';
        btn.textContent = 'Delete';
        btn.classList.remove('is-armed');
      }, 3500);
      return;
    }
    window.clearTimeout(delArmed.timer);
    delArmed.id = '';
    btn.disabled = true;
    btn.textContent = 'Deleting…';
    api('/api/items/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (data) {
      applyState(data.state);
      renderAdmin();
      renderGrid();
      toast('Deleted ' + item.name);
    }).catch(function (err) {
      toast(err.message || 'Could not delete the item');
      renderAdmin();
    });
  }

  document.getElementById('admin-table').addEventListener('click', function (e) {
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) { handleDelete(delBtn); return; }
    const btn = e.target.closest('[data-save]');
    if (!btn) return;
    const row = btn.closest('[data-row]');
    const id = row.getAttribute('data-row');
    const item = items.find(function (i) { return i.id === id; });
    if (!item) return;
    const readNum = function (name, fallback) {
      const el = row.querySelector('[data-field="' + name + '"]');
      const v = parseInt(el.value, 10);
      return isNaN(v) || v < 0 ? fallback : v;
    };
    const readText = function (name, fallback) {
      const el = row.querySelector('[data-field="' + name + '"]');
      const v = el ? el.value.trim() : '';
      return v || fallback;
    };
    saveRow(id, {
      name: readText('name', item.name),
      prefix: readText('prefix', item.prefix),
      stock: readNum('stock', item.stock),
      cooldown: readNum('cooldown', item.cooldown),
      daily: readNum('daily', item.daily),
      active: row.querySelector('[data-field="active"]').checked
    }, 'Saved ' + readText('name', item.name));
  });

  document.getElementById('admin-table').addEventListener('change', function (e) {
    const input = e.target.closest('[data-field="active"]');
    if (!input) return;
    const row = input.closest('[data-row]');
    const id = row.getAttribute('data-row');
    const item = items.find(function (i) { return i.id === id; });
    if (!item) return;
    saveRow(id, { active: input.checked }, (input.checked ? 'Enabled ' : 'Disabled ') + item.name);
  });

  document.getElementById('admin-table').addEventListener('change', function (e) {
    const input = e.target.closest('[data-upload]');
    if (!input || !input.files || !input.files.length) return;
    const file = input.files[0];
    const row = input.closest('[data-row]');
    const id = row.getAttribute('data-row');
    const item = items.find(function (i) { return i.id === id; });
    if (!item) return;
    const wrap = input.closest('.file-btn');
    const label = wrap.querySelector('[data-upload-label]');
    const original = label.textContent;
    wrap.classList.add('is-busy');
    label.textContent = 'Reading file…';

    readStockFile(file).then(function (codes) {
      label.textContent = 'Uploading…';
      return api('/api/items/' + encodeURIComponent(id) + '/codes', {
        method: 'POST',
        body: JSON.stringify({ codes: codes, mode: 'replace' })
      }).then(function (data) {
        applyState(data.state);
        renderAdmin();
        renderGrid();
        toast('Loaded ' + codes.length + ' codes into ' + item.name);
      });
    }).catch(function (err) {
      toast(err.message || 'Could not read that file');
      wrap.classList.remove('is-busy');
      label.textContent = original;
    }).then(function () {
      input.value = '';
    });
  });

  function setupCreateForm() {
    const form = document.getElementById('create-form');
    const fileInput = document.getElementById('c-file');
    const fileLabel = form.querySelector('[data-file-label]');
    if (!form) return;
    fileInput.addEventListener('change', function () {
      fileLabel.textContent = fileInput.files && fileInput.files[0]
        ? fileInput.files[0].name
        : 'Choose file';
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      const nameEl = document.getElementById('c-name');
      const name = nameEl.value.trim();
      if (!name) { nameEl.focus(); return; }
      const submit = form.querySelector('button[type="submit"]');
      const payload = {
        name: name,
        cat: document.getElementById('c-cat').value.trim(),
        prefix: document.getElementById('c-prefix').value.trim(),
        desc: document.getElementById('c-desc').value.trim(),
        stock: document.getElementById('c-stock').value,
        cooldown: document.getElementById('c-cooldown').value,
        daily: document.getElementById('c-daily').value
      };
      const file = fileInput.files && fileInput.files[0];
      submit.disabled = true;
      submit.textContent = file ? 'Reading file…' : 'Adding…';
      const codesPromise = file ? readStockFile(file) : Promise.resolve([]);
      codesPromise.then(function (codes) {
        if (codes.length) payload.codes = codes;
        return api('/api/items', { method: 'POST', body: JSON.stringify(payload) });
      }).then(function (data) {
        applyState(data.state);
        form.reset();
        fileLabel.textContent = 'Choose file';
        submit.disabled = false;
        submit.textContent = 'Add item';
        renderAdmin();
        renderGrid();
        toast('Added ' + name + (payload.codes ? ' with ' + payload.codes.length + ' codes' : ''));
        nameEl.focus();
      }).catch(function (err) {
        toast(err.message || 'Could not add the item');
        submit.disabled = false;
        submit.textContent = 'Add item';
      });
    });
  }
  setupCreateForm();

  let resetArmed = false;
  let resetTimer = null;
  const resetBtn = document.getElementById('reset-uses');
  resetBtn.addEventListener('click', function () {
    if (!resetArmed) {
      resetArmed = true;
      resetBtn.textContent = 'Click again to confirm';
      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(function () {
        resetArmed = false;
        resetBtn.textContent = 'Reset counters';
      }, 3500);
      return;
    }
    window.clearTimeout(resetTimer);
    resetArmed = false;
    resetBtn.textContent = 'Reset counters';
    api('/api/usage/reset', { method: 'POST' }).then(function (data) {
      applyState(data.state);
      renderAdmin();
      renderGrid();
      toast('Counters reset');
    }).catch(function (err) {
      toast(err.message || 'Could not reset');
    });
  });

  /* ---------- views ---------- */
  const views = {
    store: document.getElementById('view-store'),
    admin: document.getElementById('view-admin')
  };
  document.querySelectorAll('[data-view]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const target = btn.getAttribute('data-view');
      Object.keys(views).forEach(function (k) { views[k].classList.toggle('is-hidden', k !== target); });
      document.querySelectorAll('.nav-btn').forEach(function (b) {
        const on = b.getAttribute('data-view') === target;
        b.classList.toggle('is-active', on);
        if (on) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  /* ---------- events ---------- */
  grid.addEventListener('click', function (e) {
    if (e.target.closest('[data-retry]')) { refresh(); return; }
    const btn = e.target.closest('[data-gen]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.card');
    if (card) generate(card.getAttribute('data-id'));
  });

  filtersEl.addEventListener('click', function (e) {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    activeFilter = chip.getAttribute('data-filter');
    renderFilters();
    renderGrid();
  });

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-done').addEventListener('click', closeModal);
  document.getElementById('copy-btn').addEventListener('click', copyCode);
  modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !modal.classList.contains('is-hidden')) closeModal();
  });

  /* ---------- init ---------- */
  function renderAll() {
    renderFilters();
    renderGrid();
    updateHeroStats();
    if (authed) renderAdmin();
  }
  renderGrid();
  refresh();
  window.setInterval(tick, 1000);
})();
