// Двухпанельный UI Файлового менеджера для /operator поверх DataChannel `fm` (Волна 3).
// Весь DOM строится только через createElement/textContent (без innerHTML), тексты — из словаря t().
import {
  FM_MAX_BYTES, FM_CHUNK_BYTES, makeFmId, validateSafeEntryName,
  encodeFmChunk, decodeFmChunk, parseFmMessage,
} from '../client/lib/file-manager.mjs';

const UPLOAD_HIGH_WATER = 1024 * 1024;
const UPLOAD_LOW_WATER = 256 * 1024;

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDate(ms, locale) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString(locale || undefined, { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '';
  }
}

export function createFileManagerUi({ $, text, show, hide, t, getLocale, getChannel, onToast }) {
  let allowed = false;
  let roots = [];
  let currentPath = '';
  let parentPath = null;
  let entries = [];
  let selectedPaths = new Set();
  let sortMode = 'name';
  let searchQuery = '';
  let localQueue = []; // { id, file, status: 'ready'|'uploading'|'paused'|'done'|'error', sent, total, reason }
  let activeUploadId = null;
  const pendingReqs = new Map(); // reqId -> { resolve, timer }
  const downloads = new Map(); // transferId -> { name, size, received, chunks: Uint8Array[] }
  let uploadAcks = new Map(); // transferId -> resolve

  function sendJson(obj) {
    const dc = getChannel?.();
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function request(payload, timeoutMs = 15_000) {
    const reqId = payload.reqId || makeFmId('req');
    return new Promise((resolve) => {
      if (!sendJson({ ...payload, reqId })) {
        resolve({ ok: false, reason: 'no-channel' });
        return;
      }
      const timer = setTimeout(() => {
        pendingReqs.delete(reqId);
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      pendingReqs.set(reqId, { resolve, timer });
    });
  }

  function setStatus(msg) {
    text($('fm-status'), msg || '');
  }

  function updateConsentView() {
    if (allowed) {
      hide($('fm-consent-card'));
      show($('fm-panes'));
    } else {
      show($('fm-consent-card'));
      hide($('fm-panes'));
    }
  }

  function renderRoots() {
    const box = $('fm-roots');
    if (!box) return;
    box.replaceChildren();
    for (const r of roots) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fm-root-pill';
      if (currentPath && (currentPath === r.path || currentPath.startsWith(r.path))) {
        btn.classList.add('active');
      }
      btn.textContent = r.label;
      btn.title = r.path;
      btn.addEventListener('click', () => void openPath(r.path));
      box.appendChild(btn);
    }
  }

  function renderBreadcrumbs() {
    const box = $('fm-breadcrumbs');
    if (!box) return;
    box.replaceChildren();
    if (!currentPath) return;
    const isWin = /^[a-zA-Z]:\\/.test(currentPath);
    const sep = isWin ? '\\' : '/';
    const parts = currentPath.split(/[\\/]+/).filter(Boolean);
    let acc = isWin ? '' : '/';
    if (!isWin) {
      const rootBtn = document.createElement('button');
      rootBtn.type = 'button';
      rootBtn.className = 'fm-crumb';
      rootBtn.textContent = '/';
      rootBtn.addEventListener('click', () => void openPath('/'));
      box.appendChild(rootBtn);
    }
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (isWin && i === 0) acc = `${part}\\`;
      else acc = acc.endsWith(sep) ? `${acc}${part}` : `${acc}${sep}${part}`;
      const target = acc;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fm-crumb';
      btn.textContent = part;
      btn.addEventListener('click', () => void openPath(target));
      box.appendChild(btn);
    }
  }

  function sortedFilteredEntries() {
    const q = searchQuery.trim().toLowerCase();
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : [...entries];
    list.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      if (sortMode === 'size') return b.size - a.size || a.name.localeCompare(b.name);
      if (sortMode === 'mtime') return b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
    return list;
  }

  function renderRemoteEntries() {
    const listEl = $('fm-remote-list');
    if (!listEl) return;
    listEl.replaceChildren();
    const items = sortedFilteredEntries();
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'note fm-empty';
      empty.textContent = t('fm.emptyDir');
      listEl.appendChild(empty);
      return;
    }
    const loc = getLocale?.();
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'fm-row';
      if (selectedPaths.has(item.path)) row.classList.add('selected');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedPaths.has(item.path);
      cb.addEventListener('change', () => {
        if (cb.checked) selectedPaths.add(item.path);
        else selectedPaths.delete(item.path);
        row.classList.toggle('selected', cb.checked);
      });

      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'fm-name';
      nameBtn.textContent = item.kind === 'dir' ? `📁 ${item.name}` : `📄 ${item.name}`;
      nameBtn.title = item.name;
      nameBtn.addEventListener('click', () => {
        if (item.kind === 'dir') void openPath(item.path);
        else {
          if (selectedPaths.has(item.path)) selectedPaths.delete(item.path);
          else selectedPaths.add(item.path);
          renderRemoteEntries();
        }
      });

      const meta = document.createElement('span');
      meta.className = 'fm-meta';
      meta.textContent = item.kind === 'dir' ? fmtDate(item.mtimeMs, loc) : `${fmtSize(item.size)} · ${fmtDate(item.mtimeMs, loc)}`;

      const acts = document.createElement('span');
      acts.className = 'fm-row-actions';
      if (item.kind === 'file') {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'fm-mini-btn';
        dlBtn.textContent = t('fm.download');
        dlBtn.addEventListener('click', () => void downloadRemoteFile(item));
        acts.appendChild(dlBtn);
      }
      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'fm-mini-btn';
      renBtn.textContent = t('fm.rename');
      renBtn.addEventListener('click', () => void renameRemoteEntry(item));
      acts.appendChild(renBtn);

      const trBtn = document.createElement('button');
      trBtn.type = 'button';
      trBtn.className = 'fm-mini-btn danger';
      trBtn.textContent = t('fm.trash');
      trBtn.addEventListener('click', () => void trashRemoteEntry(item));
      acts.appendChild(trBtn);

      row.append(cb, nameBtn, meta, acts);
      listEl.appendChild(row);
    }
  }

  function renderLocalQueue() {
    const listEl = $('fm-local-list');
    if (!listEl) return;
    listEl.replaceChildren();
    if (localQueue.length === 0) {
      const p = document.createElement('p');
      p.className = 'note fm-empty';
      p.textContent = t('fm.localEmpty');
      listEl.appendChild(p);
      return;
    }
    for (const item of localQueue) {
      const row = document.createElement('div');
      row.className = 'fm-row';

      const name = document.createElement('span');
      name.className = 'fm-name-text';
      name.textContent = item.file.name;
      name.title = item.file.webkitRelativePath || item.file.name;

      const pct = item.total > 0 ? Math.min(100, Math.round((item.sent / item.total) * 100)) : 100;
      const meta = document.createElement('span');
      meta.className = 'fm-meta';
      if (item.status === 'uploading') meta.textContent = `${pct}% (${fmtSize(item.sent)} / ${fmtSize(item.total)})`;
      else if (item.status === 'done') meta.textContent = t('fm.statusDone');
      else if (item.status === 'paused') meta.textContent = `${t('fm.statusPaused')} (${pct}%)`;
      else if (item.status === 'error') meta.textContent = t('fm.statusError', { reason: item.reason || '?' });
      else meta.textContent = fmtSize(item.total);

      const acts = document.createElement('span');
      acts.className = 'fm-row-actions';
      if (item.status === 'ready') {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'fm-mini-btn';
        upBtn.textContent = t('fm.upload');
        upBtn.addEventListener('click', () => void uploadQueueItem(item, { resume: false }));
        acts.appendChild(upBtn);
      } else if (item.status === 'paused' || item.status === 'error') {
        const resBtn = document.createElement('button');
        resBtn.type = 'button';
        resBtn.className = 'fm-mini-btn';
        resBtn.textContent = t('fm.resume');
        resBtn.addEventListener('click', () => void uploadQueueItem(item, { resume: true }));
        acts.appendChild(resBtn);
      } else if (item.status === 'uploading') {
        const canBtn = document.createElement('button');
        canBtn.type = 'button';
        canBtn.className = 'fm-mini-btn danger';
        canBtn.textContent = t('common.cancel');
        canBtn.addEventListener('click', () => {
          item.status = 'paused';
          sendJson({ type: 'fm-cancel', transferId: item.id });
          renderLocalQueue();
        });
        acts.appendChild(canBtn);
      }
      row.append(name, meta, acts);
      listEl.appendChild(row);
    }
  }

  async function loadRoots() {
    setStatus(t('common.loading'));
    const res = await request({ type: 'fm-roots' });
    if (!res.ok) {
      if (res.reason === 'fm-not-allowed') {
        allowed = false;
        updateConsentView();
      }
      setStatus(t('fm.errOp', { reason: res.reason || '?' }));
      return;
    }
    allowed = true;
    updateConsentView();
    roots = res.roots ?? [];
    renderRoots();
    if (roots.length > 0) {
      await openPath(currentPath || roots[0].path);
    } else {
      setStatus('');
    }
  }

  async function openPath(dirPath) {
    if (!dirPath) return;
    setStatus(t('common.loading'));
    const res = await request({ type: 'fm-list', path: dirPath });
    if (!res.ok) {
      if (res.reason === 'fm-not-allowed') {
        allowed = false;
        updateConsentView();
      }
      setStatus(t('fm.errOp', { reason: res.reason || '?' }));
      return;
    }
    currentPath = res.path || dirPath;
    parentPath = res.parent ?? null;
    entries = res.entries ?? [];
    selectedPaths.clear();
    renderRoots();
    renderBreadcrumbs();
    renderRemoteEntries();
    setStatus(res.truncated ? t('fm.truncated', { count: entries.length }) : '');
  }

  async function createFolder() {
    if (!currentPath) return;
    const raw = window.prompt(t('fm.mkdirPrompt'));
    if (raw === null) return;
    const nv = validateSafeEntryName(raw);
    if (!nv.ok) { setStatus(t('fm.badName')); return; }
    const res = await request({ type: 'fm-mkdir', parentPath: currentPath, name: nv.name });
    if (!res.ok) { setStatus(t('fm.errOp', { reason: res.reason || '?' })); return; }
    onToast?.(t('fm.mkdirDone'));
    await openPath(currentPath);
  }

  async function renameRemoteEntry(item) {
    const raw = window.prompt(t('fm.renamePrompt', { name: item.name }), item.name);
    if (raw === null || raw.trim() === item.name) return;
    const nv = validateSafeEntryName(raw);
    if (!nv.ok) { setStatus(t('fm.badName')); return; }
    const res = await request({ type: 'fm-rename', path: item.path, newName: nv.name });
    if (!res.ok) { setStatus(t('fm.errOp', { reason: res.reason || '?' })); return; }
    onToast?.(t('fm.renameDone'));
    await openPath(currentPath);
  }

  async function trashRemoteEntry(item) {
    if (!window.confirm(t('fm.trashConfirm', { name: item.name }))) return;
    const res = await request({ type: 'fm-trash', path: item.path });
    if (!res.ok) { setStatus(t('fm.errOp', { reason: res.reason || '?' })); return; }
    onToast?.(t('fm.trashDone'));
    await openPath(currentPath);
  }

  async function downloadRemoteFile(item) {
    if (item.kind !== 'file') return;
    if (item.size > FM_MAX_BYTES) { setStatus(t('fm.tooBig')); return; }
    const transferId = makeFmId('dl');
    downloads.set(transferId, { name: item.name, size: item.size, received: 0, chunks: [] });
    setStatus(t('fm.downloading', { name: item.name }));
    const res = await request({ type: 'fm-download', transferId, path: item.path, offset: 0 });
    if (!res.ok) {
      downloads.delete(transferId);
      setStatus(t('fm.errOp', { reason: res.reason || '?' }));
    }
  }

  async function downloadSelected() {
    const targets = entries.filter((e) => e.kind === 'file' && selectedPaths.has(e.path));
    for (const item of targets) await downloadRemoteFile(item);
  }

  function addLocalFiles(fileList) {
    const files = Array.from(fileList ?? []);
    for (const file of files) {
      if (file.size > FM_MAX_BYTES) {
        setStatus(t('fm.tooBig'));
        continue;
      }
      localQueue.push({
        id: makeFmId('up'),
        file,
        status: 'ready',
        sent: 0,
        total: file.size,
        reason: '',
      });
    }
    renderLocalQueue();
  }

  async function waitBufferLow(dc) {
    if (dc.bufferedAmount <= UPLOAD_HIGH_WATER) return true;
    return new Promise((resolve) => {
      dc.bufferedAmountLowThreshold = UPLOAD_LOW_WATER;
      const done = () => {
        dc.removeEventListener?.('bufferedamountlow', done);
        dc.removeEventListener?.('close', fail);
        resolve(dc.readyState === 'open');
      };
      const fail = () => {
        dc.removeEventListener?.('bufferedamountlow', done);
        dc.removeEventListener?.('close', fail);
        resolve(false);
      };
      dc.addEventListener?.('bufferedamountlow', done, { once: true });
      dc.addEventListener?.('close', fail, { once: true });
      setTimeout(done, 5000);
    });
  }

  async function uploadQueueItem(item, { resume = false } = {}) {
    if (!allowed || !currentPath) { setStatus(t('fm.needAccess')); return; }
    if (activeUploadId) return;
    const dc = getChannel?.();
    if (!dc || dc.readyState !== 'open') { setStatus(t('fm.errOp', { reason: 'no-channel' })); return; }
    const nv = validateSafeEntryName(item.file.name);
    if (!nv.ok) { item.status = 'error'; item.reason = nv.reason; renderLocalQueue(); return; }

    activeUploadId = item.id;
    item.status = 'uploading';
    item.reason = '';
    renderLocalQueue();
    try {
      const ack = await request({
        type: 'fm-upload-init',
        transferId: item.id,
        parentPath: currentPath,
        name: nv.name,
        size: item.file.size,
        resume,
      });
      if (!ack.ok) {
        item.status = 'error';
        item.reason = ack.reason || 'init-failed';
        renderLocalQueue();
        return;
      }
      let offset = ack.offset || 0;
      item.sent = offset;
      renderLocalQueue();
      while (offset < item.file.size) {
        if (item.status !== 'uploading' || dc.readyState !== 'open') {
          item.status = 'paused';
          renderLocalQueue();
          return;
        }
        const okBuf = await waitBufferLow(dc);
        if (!okBuf || item.status !== 'uploading') {
          item.status = 'paused';
          renderLocalQueue();
          return;
        }
        const slice = item.file.slice(offset, Math.min(offset + FM_CHUNK_BYTES, item.file.size));
        const buf = new Uint8Array(await slice.arrayBuffer());
        dc.send(encodeFmChunk(item.id, buf));
        offset += buf.byteLength;
        item.sent = offset;
        renderLocalQueue();
      }
      const fin = await request({ type: 'fm-upload-done', transferId: item.id }, 30_000);
      if (!fin.ok) {
        item.status = 'error';
        item.reason = fin.reason || 'commit-failed';
        renderLocalQueue();
        return;
      }
      item.status = 'done';
      renderLocalQueue();
      onToast?.(t('fm.uploadDone', { name: nv.name }));
      await openPath(currentPath);
    } catch {
      item.status = 'paused';
      renderLocalQueue();
    } finally {
      activeUploadId = null;
    }
  }

  async function uploadAllReady() {
    for (const item of localQueue) {
      if (item.status === 'ready') await uploadQueueItem(item, { resume: false });
    }
  }

  function handleMessage(raw) {
    if (typeof raw !== 'string') {
      const dec = decodeFmChunk(raw);
      if (!dec) return;
      const dl = downloads.get(dec.transferId);
      if (!dl) return;
      dl.chunks.push(new Uint8Array(dec.payload));
      dl.received += dec.payload.byteLength;
      const pct = dl.size > 0 ? Math.min(100, Math.round((dl.received / dl.size) * 100)) : 100;
      setStatus(t('fm.downloadProgress', { name: dl.name, pct }));
      return;
    }

    const msg = parseFmMessage(raw);
    if (!msg) return;

    if (msg.type === 'fm-consent-state') {
      allowed = msg.allowed === true;
      updateConsentView();
      if (allowed) {
        onToast?.(t('fm.accessGranted'));
        void loadRoots();
      } else if (msg.reason === 'denied') {
        text($('fm-consent-status'), t('fm.accessDenied'));
      } else if (msg.reason === 'pending-consent') {
        text($('fm-consent-status'), t('fm.accessPending'));
      }
      return;
    }

    if (msg.type === 'fm-download-done') {
      const dl = downloads.get(msg.transferId);
      downloads.delete(msg.transferId);
      if (!dl) return;
      if (!msg.ok) {
        setStatus(t('fm.errOp', { reason: msg.reason || 'download-failed' }));
        return;
      }
      const blob = new Blob(dl.chunks, { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = dl.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setStatus(t('fm.downloadDone', { name: dl.name }));
      return;
    }

    if (msg.reqId && pendingReqs.has(msg.reqId)) {
      const p = pendingReqs.get(msg.reqId);
      pendingReqs.delete(msg.reqId);
      clearTimeout(p.timer);
      p.resolve(msg);
      return;
    }

    if (msg.transferId && uploadAcks.has(msg.transferId)) {
      const fn = uploadAcks.get(msg.transferId);
      uploadAcks.delete(msg.transferId);
      fn(msg);
    }
  }

  function wireDom() {
    $('btn-fm-request-access')?.addEventListener('click', () => {
      text($('fm-consent-status'), t('fm.accessPending'));
      if (!sendJson({ type: 'fm-consent-req' })) {
        text($('fm-consent-status'), t('fm.errOp', { reason: 'no-channel' }));
      }
    });
    $('btn-fm-up')?.addEventListener('click', () => {
      if (parentPath) void openPath(parentPath);
    });
    $('btn-fm-refresh')?.addEventListener('click', () => {
      if (currentPath) void openPath(currentPath);
      else void loadRoots();
    });
    $('btn-fm-mkdir')?.addEventListener('click', () => void createFolder());
    $('btn-fm-download-sel')?.addEventListener('click', () => void downloadSelected());
    $('fm-search')?.addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      renderRemoteEntries();
    });
    $('fm-sort')?.addEventListener('change', (e) => {
      sortMode = e.target.value || 'name';
      renderRemoteEntries();
    });
    $('btn-fm-pick-local')?.addEventListener('click', () => $('fm-local-input')?.click());
    $('btn-fm-pick-dir')?.addEventListener('click', () => $('fm-local-dir-input')?.click());
    $('fm-local-input')?.addEventListener('change', (e) => {
      addLocalFiles(e.target.files);
      e.target.value = '';
    });
    $('fm-local-dir-input')?.addEventListener('change', (e) => {
      addLocalFiles(e.target.files);
      e.target.value = '';
    });
    $('btn-fm-upload-all')?.addEventListener('click', () => void uploadAllReady());

    const drop = $('fm-local-drop');
    drop?.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
    drop?.addEventListener('dragleave', () => drop.classList.remove('dragover'));
    drop?.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('dragover');
      addLocalFiles(e.dataTransfer?.files);
    });
  }

  function onOpen() {
    updateConsentView();
    renderLocalQueue();
    if (allowed && roots.length === 0) void loadRoots();
  }

  function reset() {
    allowed = false;
    roots = [];
    currentPath = '';
    parentPath = null;
    entries = [];
    selectedPaths.clear();
    localQueue = [];
    activeUploadId = null;
    for (const p of pendingReqs.values()) { clearTimeout(p.timer); p.resolve({ ok: false, reason: 'closed' }); }
    pendingReqs.clear();
    downloads.clear();
    uploadAcks.clear();
    text($('fm-consent-status'), '');
    setStatus('');
    $('fm-roots')?.replaceChildren();
    $('fm-breadcrumbs')?.replaceChildren();
    $('fm-remote-list')?.replaceChildren();
    $('fm-local-list')?.replaceChildren();
    updateConsentView();
  }

  wireDom();
  updateConsentView();

  return {
    handleMessage,
    onOpen,
    reset,
    loadRoots,
    setAllowed(next) {
      allowed = Boolean(next);
      updateConsentView();
    },
  };
}
