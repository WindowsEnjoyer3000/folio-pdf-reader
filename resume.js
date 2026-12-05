const LAST = 'folio.last-document';
const GUIDE = 'folio.guide-enabled';
const byId = id => document.getElementById(id);
const read = key => {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
};
function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Private or full storage. */ }
}

// Fingerprint the visible passage without retaining any words from the PDF.
export function passageSignature(text) {
  const clean = text.trim().replace(/\s+/gu, ' ');
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i++) hash = Math.imul(hash ^ clean.charCodeAt(i), 16777619);
  return clean.length + '-' + (hash >>> 0).toString(36);
}

export function locatePassage(signatures, anchor) {
  if (!anchor || !signatures.length) return -1;
  const index = Math.max(0, Math.min(signatures.length - 1, Number.isInteger(anchor.index) ? anchor.index : 0));
  if (signatures[index] === anchor.signature) return index;
  let closest = -1;
  signatures.forEach((value, i) => {
    if (value === anchor.signature && (closest < 0 || Math.abs(i - index) < Math.abs(closest - index))) closest = i;
  });
  return closest < 0 ? index : closest;
}

let dbPromise;
function database() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('folio.kept-pdfs', 2);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (event.oldVersion === 0) db.createObjectStore('files');
        const names = db.createObjectStore('names');
        if (event.oldVersion === 1) {
          const old = request.transaction.objectStore('files').openCursor();
          old.onsuccess = () => {
            const cursor = old.result;
            if (cursor) { names.put(cursor.value.name, cursor.key); cursor.continue(); }
          };
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); dbPromise = null; };
        resolve(request.result);
      };
    }).catch(error => { dbPromise = null; throw error; });
  }
  return dbPromise;
}

async function transaction(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const write = mode === 'readwrite';
    const tx = db.transaction(write ? ['files', 'names'] : 'files', mode);
    const request = action(tx.objectStore('files'), write ? tx.objectStore('names') : null);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Storage unavailable.'));
  });
}

export function createResume({ openDocument, pickFile, goToPage, notice }) {
  const article = byId('reader-text');
  const announcement = document.createElement('span');
  announcement.className = 'sr-only';
  announcement.setAttribute('role', 'status');
  article.after(announcement);
  let current = null, page = 0, file = null, retained = false, rendered = false;
  let elements = [], signatures = [], record = {}, index = -1, busy = false;
  let guide = read(GUIDE) === true;
  let scrollTimer, boundary, restoring = false, flashTimer, epoch = 0;
  let historyPaused = false;
  let last = read(LAST);
  if (!last || typeof last.name !== 'string' || typeof last.key !== 'string') last = null;

  const catalog = new Map();
  const shelf = document.createElement('div');
  shelf.className = 'kept-shelf';
  shelf.hidden = true;
  const chooser = document.createElement('select');
  chooser.id = 'kept-choice';
  const shelfLabel = document.createElement('label');
  shelfLabel.htmlFor = chooser.id;
  shelfLabel.textContent = 'Kept on this device';
  const openKept = document.createElement('button');
  openKept.type = 'button'; openKept.className = 'menu-action'; openKept.textContent = 'Open selected PDF';
  const forgetKept = document.createElement('button');
  forgetKept.type = 'button'; forgetKept.className = 'menu-action'; forgetKept.textContent = 'Forget selected PDF';
  shelf.append(shelfLabel, chooser, openKept, forgetKept);
  byId('forget-pdf').after(shelf);
  function refreshShelf() {
    const chosen = chooser.value;
    chooser.replaceChildren();
    for (const [key, name] of catalog) {
      if (key !== current?.positionKey) chooser.add(new Option(name, key));
    }
    if ([...chooser.options].some(option => option.value === chosen)) chooser.value = chosen;
    shelf.hidden = !chooser.options.length;
    retained = catalog.has(current?.positionKey);
    controls();
  }
  async function loadCatalog() {
    const db = await database();
    const tx = db.transaction('names', 'readonly');
    const req = tx.objectStore('names').openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        catalog.set(cursor.key, cursor.value);
        cursor.continue();
      } else refreshShelf();
    };
  }
  async function openSaved(key) {
    const token = epoch;
    try {
      const saved = await getKept(key);
      if (epoch !== token) return;
      if (saved) return openDocument(saved);
      catalog.delete(key); refreshShelf();
    } catch { /* Offer a direct, user-activated file picker. */ }
    if (epoch === token) notice('The local copy is unavailable. Reopen the original PDF.', 'Choose PDF', pickFile);
  }
  openKept.addEventListener('click', () => openSaved(chooser.value));
  forgetKept.addEventListener('click', async () => {
    const key = chooser.value;
    if (!key) return;
    try {
      await transaction('readwrite', (files, names) => { names.delete(key); return files.delete(key); });
      catalog.delete(key); refreshShelf();
      notice('Saved PDF removed from this device.');
    } catch { notice('Could not remove the saved PDF. Please try again.'); }
  });

  function recordKey() { return 'folio.passage.' + current.positionKey; }
  function save() { if (current && !historyPaused) store(recordKey(), record); }
  function setLast() {
    if (!current || current.sample || historyPaused) return;
    if (last?.key === current.positionKey && last.page === page && last.name === file?.name) return;
    last = {key: current.positionKey, name: file?.name || current.name, page};
    store(LAST, last);
  }
  function chromeBottom() {
    let edge = 0;
    for (const selector of ['.masthead', '.page-bar']) {
      const bar = document.querySelector(selector);
      if (!bar || !['sticky', 'fixed'].includes(getComputedStyle(bar).position)) continue;
      const rect = bar.getBoundingClientRect();
      if (rect.height && rect.top <= edge + 5) edge = Math.max(edge, rect.bottom);
    }
    return Math.max(0, Math.min(innerHeight * 0.6, edge));
  }
  function readingEdge() { return chromeBottom() + 16; }
  function visibleIndex() {
    if (!elements.length) return -1;
    const edge = readingEdge();
    const i = elements.findIndex(el => el.getBoundingClientRect().bottom > edge);
    return i < 0 ? elements.length - 1 : i;
  }
  function capture() {
    if (!rendered || !current || !elements.length || restoring || article.hidden) return;
    const i = visibleIndex();
    const rect = elements[i].getBoundingClientRect();
    const offset = Math.max(0, Math.min(.98, (readingEdge() - rect.top) / Math.max(1, rect.height)));
    record.latest = {page, index: i, signature: signatures[i], offset};
    if (guide && record.mark?.page !== page && i !== index) { paint(i); controls(); }
    save();
  }
  function controls() {
    const available = rendered && elements.length > 0;
    const demoOrEmpty = !current || current.sample;
    const resumeButton = byId('continue-book');
    resumeButton.hidden = !last || !demoOrEmpty;
    if (last) resumeButton.textContent = 'Continue ' + last.name + ' · page ' + last.page;
    byId('keep-pdf').hidden = !file || retained;
    byId('keep-pdf').disabled = busy;
    byId('forget-pdf').hidden = !file || !retained;
    byId('forget-pdf').disabled = busy;
    byId('guide-toggle').disabled = !available;
    byId('guide-toggle').setAttribute('aria-pressed', String(guide));
    const mark = record.mark?.page === page;
    byId('clear-mark').hidden = !mark;
    for (const [id, delta] of [['passage-prev', -1], ['passage-next', 1]]) {
      const button = byId(id);
      button.hidden = !(available && guide);
      const i = index < 0 && available ? visibleIndex() : index;
      button.disabled = !available || (delta < 0 ? i <= 0 && page <= 1 : i >= elements.length - 1 && page >= current.document.numPages);
    }
  }
  function paint(i, flash = false) {
    for (const node of elements) {
      node.removeAttribute('aria-current');
      node.removeAttribute('data-current-passage');
      node.removeAttribute('data-resumed-passage');
    }
    index = i;
    if (i < 0 || !elements[i]) return;
    if (guide || record.mark?.page === page) {
      elements[i].setAttribute('data-current-passage', '');
      elements[i].setAttribute('aria-current', 'location');
    }
    if (flash) {
      elements[i].setAttribute('data-resumed-passage', '');
      const node = elements[i];
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => node.removeAttribute('data-resumed-passage'), 1800);
    }
  }
  function align(i, offset = 0) {
    const el = elements[i];
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (offset === 0 && rect.top >= readingEdge() && rect.top < innerHeight * .42) return;
    const target = readingEdge() + (offset > 0 ? 0 : Math.min(42, innerHeight * .06));
    window.scrollBy({top: rect.top + rect.height * offset - target, behavior:'instant'});
  }
  function selectPassage(i, {scroll = true} = {}) {
    if (!rendered || !elements[i]) return;
    record.mark = {page, index: i, signature: signatures[i], offset: 0};
    save(); paint(i);
    announcement.textContent = 'Marked paragraph ' + (i + 1) + ' of ' + elements.length +
      ', page ' + page + '. ' + elements[i].textContent.slice(0, 100);
    if (scroll) align(i);
    controls();
  }
  function restore() {
    if (!rendered || !elements.length) return;
    const manual = record.mark?.page === page;
    const anchor = manual ? record.mark : record.latest?.page === page ? record.latest : null;
    const i = locatePassage(signatures, anchor);
    if (i >= 0) {
      restoring = true;
      paint(i, !guide);
      align(i, Number.isFinite(anchor.offset) ? anchor.offset : 0);
      restoring = false;
    } else paint(guide ? visibleIndex() : -1);
    controls();
  }
  function beforeRender() {
    clearTimeout(scrollTimer);
    capture();
    rendered = false;
    elements = [];
    signatures = [];
    index = -1;
    controls();
  }
  function afterRender(book, number) {
    if (book !== current) return;
    page = number;
    setLast();
    rendered = !article.hidden;
    elements = rendered ? Array.from(article.children).filter(el => el.matches('p,h2')) : [];
    signatures = elements.map(el => passageSignature(el.textContent));
    if (boundary && boundary.page === page && boundary.key === current.positionKey && elements.length) {
      selectPassage(boundary.last ? elements.length - 1 : 0);
    } else restore();
    boundary = null;
    controls();
  }
  function documentOpened(book, openedFile, number) {
    beforeRender();
    epoch++;
    historyPaused = false;
    current = book;
    file = openedFile || null;
    page = number;
    record = read(recordKey()) || {};
    retained = false;
    busy = false;
    boundary = null;
    setLast(); refreshShelf();
    if (file) {
      const key = book.positionKey;
      const token = epoch;
      transaction('readonly', files => files.count(key)).then(count => {
        if (epoch === token && !busy) { retained = count > 0; controls(); }
      }).catch(() => {});
    }
  }
  async function changeRetention(keep) {
    if (!file || busy || !current) return;
    const token = epoch;
    const key = current.positionKey;
    const sourceFile = file;
    busy = true; controls();
    try {
      const payload = keep ? {bytes: await sourceFile.arrayBuffer(), name: sourceFile.name, modified: sourceFile.lastModified} : null;
      await transaction('readwrite', (files, names) => {
        if (keep) { names.put(payload.name, key); return files.put(payload, key); }
        names.delete(key); return files.delete(key);
      });
      if (keep) catalog.set(key, sourceFile.name);
      else catalog.delete(key);
      refreshShelf();
      if (epoch !== token) return;
      retained = keep;
      notice(keep ? 'PDF kept on this device. Folio can reopen it offline.' : 'Local PDF copy removed. Reopen the original from Files when you return.');
    } catch {
      if (epoch === token) notice(keep ? 'Could not keep this PDF. Check available device storage.' : 'Could not remove the local copy. Please try again.');
    } finally { if (epoch === token) { busy = false; controls(); } }
  }
  async function getKept(key) {
    const data = await transaction('readonly', files => files.get(key));
    const source = data?.bytes ?? data?.blob;
    if (!source) return null;
    return new File([source], data.name, {type:'application/pdf',lastModified:data.modified});
  }
  async function startup(isCurrent = () => true) {
    const previous = last;
    if (!previous) return 'empty';
    let saved;
    try { saved = await getKept(previous.key); } catch { /* Files picker remains available. */ }
    if (!isCurrent() || current && !current.sample) return 'opened';
    if (!saved) { controls(); return 'reselect'; }
    await openDocument(saved);
    return 'opened';
  }
  function continueLast() {
    if (last && catalog.has(last.key)) return openSaved(last.key);
    // A user gesture must reach the native iOS file picker synchronously.
    return pickFile();
  }
  function step(delta) {
    if (!rendered || !elements.length) return;
    const i = (index < 0 ? visibleIndex() : index) + delta;
    if (i >= 0 && i < elements.length) return selectPassage(i);
    const next = page + delta;
    if (next < 1 || next > current.document.numPages) return;
    boundary = {page: next, key:current.positionKey, last: delta < 0};
    goToPage(next);
  }
  byId('page-sheet').addEventListener('click', event => {
    if (!rendered || event.target.closest('button,a,input') || window.getSelection()?.toString()) return;
    let i = elements.indexOf(event.target.closest('p,h2'));
    const line = event.target.closest('.reading-line');
    const gutter = line && event.clientX <
      line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingInlineStart || '0');
    // Plain/Light have a paper margin too. Use its vertical projection onto
    // a paragraph, leaving normal prose taps and text selection untouched.
    const marginIndex = elements.findIndex(el => {
      const rect = el.getBoundingClientRect();
      return event.clientY >= rect.top && event.clientY <= rect.bottom &&
        event.clientX >= rect.left - 32 && event.clientX <= rect.left + 1;
    });
    if (i < 0) i = marginIndex;
    if (i >= 0 && (guide || gutter || marginIndex >= 0)) selectPassage(i, {scroll:false});
  });
  byId('guide-toggle').addEventListener('click', () => {
    guide = !guide; store(GUIDE, guide);
    if (guide) {
      paint(record.mark?.page === page ? locatePassage(signatures, record.mark) : visibleIndex());
    } else paint(record.mark?.page === page ? index : -1);
    controls();
  });
  byId('clear-mark').addEventListener('click', () => {
    delete record.mark; save(); paint(guide ? visibleIndex() : -1); controls();
    announcement.textContent = 'Passage mark cleared.';
  });
  byId('passage-prev').addEventListener('click', () => step(-1));
  byId('passage-next').addEventListener('click', () => step(1));
  byId('keep-pdf').addEventListener('click', () => changeRetention(true));
  byId('forget-pdf').addEventListener('click', () => changeRetention(false));
  byId('continue-book').addEventListener('click', continueLast);
  window.addEventListener('scroll', () => {
    if (!rendered || restoring) return;
    clearTimeout(scrollTimer); scrollTimer = setTimeout(capture, 120);
  }, {passive:true});
  window.addEventListener('pagehide', capture);
  document.addEventListener('visibilitychange', () => { if (document.hidden) capture(); });
  let width = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === width) return;
    width = window.innerWidth;
    restore();
  });
  controls();
  loadCatalog().catch(() => {});
  function resetActiveHistory() {
    clearTimeout(scrollTimer);
    historyPaused = true;
    last = null;
    record = {};
    paint(-1);
    controls();
  }
  function clearHistory() {
    for (const key of Object.keys(localStorage)) {
      if (key === LAST || key.startsWith('folio.position.') || key.startsWith('folio.passage.')) {
        localStorage.removeItem(key);
      }
    }
    resetActiveHistory();
    localStorage.setItem('folio.history-cleared', String(Date.now()));
  }
  window.addEventListener('storage', event => {
    if (event.key === 'folio.history-cleared') resetActiveHistory();
  });
  return {clearHistory, savesHistory: () => !historyPaused, startup, continueLast, lastDocument: () => last, documentOpened, beforeRender, afterRender, capture, restore,
    currentPassage: () => {
      if (!rendered || !elements.length) return null;
      const i = record.mark?.page === page ? locatePassage(signatures, record.mark) : visibleIndex();
      return elements[i] || null;
    }, selectPassage};
}
