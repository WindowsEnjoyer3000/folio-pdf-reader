import { startOfflineStatus } from './offline.js';
import { createResume } from './resume.js';
import { createAids } from './aids.js';
import { wordPrefixes } from './bionic.js';
import { getDocument, GlobalWorkerOptions } from './vendor/pdf.mjs';
import { analyzePage, formatParagraph, highlightParts } from './engine.js';

const asset = path => new URL(path, import.meta.url).href;
GlobalWorkerOptions.workerSrc = asset('./vendor/pdf.worker.mjs');

const get = id => document.getElementById(id);
const sheet = get('page-sheet');
const article = get('reader-text');
const original = get('original-page');
const status = get('page-status');
const fileInput = get('pdf-input');
const pageInput = get('page-input');
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const sampleTitle = 'The art of paying attention';
const modes = new Set(modeButtons.map(button => button.dataset.mode));
const preferenceKey = 'folio.reader.preferences';
const minSize = 16;
const maxSize = 36;

function stored(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function remember(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The reader also works when storage is disabled.
  }
}

const preferences = stored(preferenceKey);
let mode = modes.has(preferences?.mode) ? preferences.mode : 'structured';
let fontSize = Number.isInteger(preferences?.fontSize)
  ? Math.min(maxSize, Math.max(minSize, preferences.fontSize))
  : 20;
let bionic = ['off', 'normal', 'strong'].includes(preferences?.bionic) ? preferences.bionic : 'normal';
let theme = preferences?.theme === 'dark' ? 'dark' : 'ivory';
let focus = preferences?.focus === true;
let book = null;
let pageNumber = 1;
let pageSequence = 0;
let uploadSequence = 0;
let pendingLoad = null;
let rendering = null;
let cachedPage = null;
let ocrJob = null;
let exportJob = null;

const resume = createResume({
  openDocument,
  pickFile: () => fileInput.click(),
  goToPage,
  notice: setNotice
});
const aids = createAids({ getPassage: () => resume.currentPassage() });
const modeLabels = {
  structured: 'Indented clauses',
  light: 'Sentence breaks',
  plain: 'Paragraphs',
  original: 'Original PDF page'
};

function savePreferences() {
  remember(preferenceKey, { mode, fontSize, theme, bionic, focus });
}

function updateAids() {
  const available = !article.hidden && Boolean(article.querySelector('p'));
  get('read-aloud').disabled = !available;
  get('word-reader').disabled = !available;
}

const passwordDialog = get('password-dialog');

function requestPassword(reason) {
  const input = get('pdf-password');
  get('password-label').textContent = reason === 2 ? 'Incorrect PDF password. Try again.' : 'Enter this PDF’s password';
  passwordDialog.returnValue = '';
  input.value = '';
  passwordDialog.showModal();
  input.focus();
  return new Promise(resolve => {
    passwordDialog.addEventListener('close', () => {
      const result = passwordDialog.returnValue === 'open' ? input.value : null;
      input.value = '';
      resolve(result);
    }, { once: true });
  });
}
get('password-cancel').addEventListener('click', () => passwordDialog.close());

function setNotice(text, actionLabel, action) {
  const notice = get('notice');
  notice.textContent = text;
  notice.hidden = !text;
  if (actionLabel && action) {
    const button = document.createElement('button');
    button.className = 'quiet-button';
    button.type = 'button';
    button.textContent = actionLabel;
    button.addEventListener('click', action);
    notice.append(' ', button);
  }
}

function updateControls() {
  const total = book?.document.numPages;
  pageInput.value = String(pageNumber);
  pageInput.disabled = !total;
  get('save-copy').disabled = !book || Boolean(exportJob);
  get('page-total').textContent = total ?? '—';
  get('page-prev').disabled = !total || pageNumber <= 1;
  get('page-next').disabled = !total || pageNumber >= total;
  get('page-kicker').textContent = 'Page ' + pageNumber;
  get('page-foot').textContent = total ? 'Page ' + pageNumber + ' of ' + total : '';
  get('view-label').textContent = sheet.dataset.original === 'true' ? modeLabels.original : modeLabels[mode];
  for (const button of modeButtons) {
    button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
  }
  document.documentElement.dataset.bionic = bionic;
  get('bionic').value = bionic;
  get('bionic').disabled = mode === 'original';
  document.documentElement.dataset.theme = theme;
  document.body.dataset.focus = String(focus);
  get('theme-toggle').textContent = theme === 'dark' ? 'Paper' : 'Dark';
  get('theme-toggle').setAttribute('aria-pressed', String(theme === 'dark'));
  get('theme-toggle').setAttribute('aria-label', theme === 'dark' ? 'Use paper theme' : 'Use dark theme');
  get('focus-mode').textContent = focus ? 'Exit focus' : 'Focus';
  get('focus-mode').setAttribute('aria-pressed', String(focus));
  get('size-down').disabled = mode === 'original' || fontSize <= minSize;
  get('size-up').disabled = mode === 'original' || fontSize >= maxSize;
  get('font-size').textContent = fontSize + ' px';
  document.documentElement.style.setProperty('--reader-size', fontSize + 'px');
}

function setStatus(message, originalButton = false) {
  status.replaceChildren(message);
  status.hidden = !message;
  if (originalButton) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Show original PDF';
    button.addEventListener('click', () => setMode('original'));
    status.append(button);
  }
}

function setMode(next) {
  if (next === mode || !modes.has(next)) return;
  mode = next;
  savePreferences();
  updateControls();
  showPage();
}

function setFontSize(next) {
  resume.capture();
  fontSize = Math.min(maxSize, Math.max(minSize, next));
  savePreferences();
  updateControls();
  resume.restore();
}

function appendWords(parent, text) {
  for (const span of wordPrefixes(text, bionic)) {
    if (span.bold) {
      const prefix = document.createElement('b');
      prefix.className = 'word-prefix';
      prefix.textContent = span.text;
      parent.append(prefix);
    } else parent.append(span.text);
  }
}

function appendHighlighted(line, text) {
  for (const part of highlightParts(text)) {
    if (part.kind === 'plain') {
      appendWords(line, part.text);
    } else {
      const emphasis = document.createElement('span');
      emphasis.className = part.kind;
      appendWords(emphasis, part.text);
      line.append(emphasis);
    }
  }
}

function textFragment({ paragraphs, headings }) {
  const content = document.createDocumentFragment();
  for (const paragraph of paragraphs) {
    if (headings?.has(paragraph)) {
      const title = document.createElement('h2');
      title.className = 'document-heading';
      title.textContent = paragraph.trim();
      content.append(title);
      continue;
    }
    const group = document.createElement('p');
    if (mode === 'plain') {
      appendWords(group, paragraph);
    } else {
      group.className = 'reading-group';
      for (const part of formatParagraph(paragraph, mode)) {
        const line = document.createElement('span');
        line.className = 'reading-line';
        if (mode === 'structured') {
          const number = document.createElement('span');
          number.className = 'line-number';
          number.setAttribute('aria-hidden', 'true');
          line.append(number);
        }
        line.style.setProperty('--indent', Math.max(0, Math.min(3, part.depth)));
        appendHighlighted(line, part.text);
        group.append(line);
      }
    }
    content.append(group);
  }
  return content;
}

async function renderOriginal(page, sequence) {
  const base = page.getViewport({ scale: 1 });
  const canvas = get('source-canvas');
  const css = getComputedStyle(sheet);
  const width = Math.max(1, sheet.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight));
  const scale = Math.min(window.devicePixelRatio || 1, 2) * width / base.width;
  const viewport = page.getViewport({ scale: Math.min(scale, 3072 / Math.max(base.width, base.height)) });
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  canvas.style.width = width + 'px';
  canvas.setAttribute('aria-label', 'Original PDF page ' + pageNumber);
  const task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport });
  rendering = task;
  try {
    await task.promise;
    if (sequence === pageSequence) original.hidden = false;
  } finally {
    if (rendering === task) rendering = null;
  }
}

async function extraction(page) {
  const parts = await page.getTextContent();
  return analyzePage(parts.items, page.getViewport({ scale: 1 }));
}

function scannedNotice(page) {
  setNotice('This page has no selectable text. Showing the original PDF.', 'Read text with OCR', () => startOcr(page));
}

async function startOcr(page) {
  const currentBook = book;
  const requestedPage = pageNumber;
  const controller = new AbortController();
  const job = { controller, book: currentBook, pageNumber: requestedPage };
  const cancel = () => controller.abort();
  let lastProgress = -10;
  ocrJob?.controller.abort();
  ocrJob = job;
  setNotice('Preparing local English OCR…', 'Cancel OCR', cancel);

  try {
    const { recognizePage } = await import('./ocr.js');
    if (controller.signal.aborted) return;
    const paragraphs = await recognizePage(page, {
      signal: controller.signal,
      onProgress(progress) {
        if (ocrJob !== job || controller.signal.aborted) return;
        const percent = Math.floor(progress * 100);
        if (!Number.isFinite(percent) || percent < lastProgress + 5) return;
        lastProgress = percent;
        const firstNode = get('notice').firstChild;
        if (firstNode) firstNode.nodeValue = 'Recognizing text locally… ' + percent + '%';
      }
    });
    if (controller.signal.aborted || ocrJob !== job) return;
    ocrJob = null;
    if (!paragraphs.some(paragraph => paragraph.trim())) {
      setNotice('OCR found no readable text on this page.', 'Try OCR again', () => startOcr(page));
      return;
    }
    currentBook.ocr.set(requestedPage, paragraphs);
    showPage();
  } catch {
    if (ocrJob !== job || controller.signal.aborted) return;
    ocrJob = null;
    setNotice('Folio could not recognize text on this page.', 'Try OCR again', () => startOcr(page));
  } finally {
    if (ocrJob === job) {
      ocrJob = null;
      if (currentBook === book && requestedPage === pageNumber && mode !== 'original') scannedNotice(page);
    }
  }
}

async function showPage() {
  if (!book) return;
  resume.beforeRender();
  aids.reset();
  const sequence = ++pageSequence;
  const currentBook = book;
  const requestedPage = pageNumber;
  const activeJob = ocrJob;
  if (activeJob && (activeJob.book !== currentBook || activeJob.pageNumber !== requestedPage || mode === 'original')) {
    ocrJob = null;
    activeJob.controller.abort();
  }
  rendering?.cancel();
  if (!ocrJob) setNotice('');
  article.hidden = true;
  updateAids();
  original.hidden = true;
  article.dataset.mode = mode;
  sheet.dataset.original = String(mode === 'original');
  get('view-label').textContent = sheet.dataset.original === 'true' ? modeLabels.original : modeLabels[mode];
  sheet.setAttribute('aria-busy', 'true');
  setStatus('Opening page ' + requestedPage + '…');

  try {
    if (cachedPage?.book !== currentBook || cachedPage.number !== requestedPage) {
      cachedPage = {
        book: currentBook,
        number: requestedPage,
        page: currentBook.document.getPage(requestedPage),
        text: null
      };
    }
    const cache = cachedPage;
    const page = await cache.page;
    if (sequence !== pageSequence) return;

    if (mode === 'original') {
      await renderOriginal(page, sequence);
      if (sequence === pageSequence) setStatus('');
      return;
    }

    const recognized = currentBook.ocr.get(requestedPage);
    cache.text ??= recognized ? null : extraction(page);
    const result = recognized ? { paragraphs: recognized } : await cache.text;
    if (sequence !== pageSequence) return;
    if (!result.paragraphs.some(paragraph => paragraph.trim())) {
      sheet.dataset.original = 'true';
      get('view-label').textContent = modeLabels.original;
      await renderOriginal(page, sequence);
      if (sequence === pageSequence) {
        setStatus('');
        if (!ocrJob && currentBook.resumeOcrPage === requestedPage) {
          currentBook.resumeOcrPage = null;
          startOcr(page);
        } else if (!ocrJob) {
          scannedNotice(page);
        }
      }
      return;
    }
    article.replaceChildren(textFragment(result));
    article.hidden = false;
    setStatus('');
    if (recognized) {
      if (resume.savesHistory()) remember(currentBook.positionKey + '.ocr-page', requestedPage);
      setNotice('Text recognized locally with English OCR. Verify the wording in the original PDF.', 'Show original PDF', () => setMode('original'));
    } else if (result.uncertain) {
      setNotice('The reading order may be uncertain on this page. Use Original to check the layout.');
    }
  } catch {
    if (sequence === pageSequence) {
      setStatus('Folio could not display this page.', mode !== 'original');
    }
  } finally {
    if (sequence === pageSequence) {
      sheet.setAttribute('aria-busy', 'false');
      resume.afterRender(currentBook, requestedPage);
      updateAids();
    }
  }
}

function goToPage(value, { scroll = true } = {}) {
  if (!book || !Number.isSafeInteger(value)) {
    pageInput.value = String(pageNumber);
    return;
  }
  const next = Math.min(book.document.numPages, Math.max(1, value));
  if (next === pageNumber) {
    pageInput.value = String(pageNumber);
    return;
  }
  resume.beforeRender();
  book.resumeOcrPage = null;
  pageNumber = next;
  if (resume.savesHistory()) remember(book.positionKey, next);
  updateControls();
  if (scroll) {
    const offset = sheet.getBoundingClientRect().top + window.scrollY;
    const header = document.querySelector('.masthead').offsetHeight;
    const bar = document.querySelector('.page-bar').offsetHeight;
    if (window.scrollY > offset - header - bar - 14) {
      window.scrollTo({ top: Math.max(0, offset - header - bar - 14), behavior: 'instant' });
    }
  }
  showPage();
}

async function openDocument(file) {
  const sequence = ++uploadSequence;
  aids.reset();
  if (exportJob) {
    exportJob.abort();
    exportJob = null;
    setExportStatus('');
    updateControls();
  }
  const oldLoad = pendingLoad;
  const sample = !file;
  let task;
  let passwordCancelled = false;
  pendingLoad = null;
  if (passwordDialog.open) passwordDialog.close();
  oldLoad?.destroy().catch(() => {});
  if (book) setNotice('Opening ' + (file ? file.name : 'the sample') + '…');
  else setStatus('Opening ' + (file ? file.name : 'the sample document') + '…');

  try {
    const source = file ? { data: new Uint8Array(await file.arrayBuffer()) } : { url: asset('./demo.pdf') };
    if (sequence !== uploadSequence) return;
    task = getDocument({
      ...source,
      isEvalSupported: false,
      standardFontDataUrl: asset('./vendor/standard_fonts/'),
      cMapUrl: asset('./vendor/cmaps/'),
      cMapPacked: true,
      wasmUrl: asset('./vendor/wasm/')
    });
    pendingLoad = task;
    task.onPassword = async (submit, reason) => {
      if (sequence !== uploadSequence) return;
      const password = await requestPassword(reason);
      if (sequence !== uploadSequence) return;
      if (password === null) {
        passwordCancelled = true;
        task.destroy().catch(() => {});
      } else submit(password);
    };
    const pdf = await task.promise;
    if (sequence !== uploadSequence) {
      await task.destroy();
      return;
    }
    resume.beforeRender();
    const oldBook = book;
    const positionKey = 'folio.position.' + (pdf.fingerprints?.[0] ?? (file ? file.name : 'sample'));
    const name = sample ? sampleTitle : file.name.replace(/\.pdf$/i, '') || 'PDF document';
    book = { document: pdf, task, sample, name, positionKey, ocr: new Map() };
    pendingLoad = null;
    cachedPage = null;
    const previousPosition = stored(positionKey);
    pageNumber = Number.isSafeInteger(previousPosition) ? Math.min(pdf.numPages, Math.max(1, previousPosition)) : 1;
    if (mode !== 'original' && stored(positionKey + '.ocr-page') === pageNumber) {
      book.resumeOcrPage = pageNumber;
    }
    resume.documentOpened(book, file, pageNumber);
    get('book-title').textContent = name;
    get('doc-kind').textContent = sample ? 'Sample PDF' : 'Document';
    document.title = name + ' · Folio';
    get('open-demo').hidden = sample;
    updateControls();
    window.scrollTo({ top: 0, behavior: 'instant' });
    showPage();
    oldBook?.task.destroy().catch(() => {});
  } catch {
    task?.destroy().catch(() => {});
    if (sequence !== uploadSequence) return;
    pendingLoad = null;
    if (passwordCancelled) {
      setNotice('');
      if (!book) {
        get('doc-kind').textContent = 'Document';
        get('book-title').textContent = 'Choose a PDF';
        get('open-demo').hidden = false;
        sheet.setAttribute('aria-busy', 'false');
        setStatus('Open a PDF to start reading.');
      }
      return;
    }
    const message = file ? 'Folio could not open this PDF. Check that the file is readable and try again.' : 'Folio could not open the sample document.';
    if (book) {
      setNotice(message);
    } else {
      get('book-title').textContent = 'No document open';
      get('open-demo').hidden = false;
      sheet.setAttribute('aria-busy', 'false');
      setStatus('Choose a PDF to start reading.');
      setNotice(message);
    }
  }
}

function setExportStatus(text, cancel) {
  const box = get('export-status');
  box.replaceChildren(text);
  box.hidden = !text;
  if (cancel) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet-button';
    button.textContent = 'Cancel';
    button.addEventListener('click', cancel);
    box.append(' ', button);
  }
}

async function saveReadingCopy() {
  if (!book || exportJob) return;
  const controller = new AbortController();
  const currentBook = book;
  const exportMode = mode === 'original' ? 'structured' : mode;
  const exportTheme = theme;
  const exportSize = fontSize;
  exportJob = controller;
  updateControls();
  setExportStatus('Preparing reading copy…', () => controller.abort());

  try {
    const { makeReadingCopy } = await import('./export.js');
    if (controller.signal.aborted) return;
    const blob = await makeReadingCopy(currentBook.document, {
      title: currentBook.name,
      mode: exportMode,
      theme: exportTheme,
      bionic,
      fontSize: exportSize,
      async getRecognized(number, sourcePage) {
        const known = currentBook.ocr.get(number);
        if (known || !sourcePage) return known;
        const { recognizePage } = await import('./ocr.js');
        const paragraphs = await recognizePage(sourcePage, {
          signal: controller.signal,
          onProgress(fraction) {
            const statusText = get('export-status').firstChild;
            if (exportJob === controller && statusText) {
              statusText.nodeValue = 'Reading scanned page ' + number + ' of ' +
                currentBook.document.numPages + ' with English OCR (' + Math.round(fraction * 100) + '%)… ';
            }
          }
        });
        if (paragraphs.length) currentBook.ocr.set(number, paragraphs);
        return paragraphs;
      },
      signal: controller.signal,
      onProgress(done, total) {
        if (exportJob !== controller || controller.signal.aborted) return;
        const text = get('export-status').firstChild;
        if (text) text.nodeValue = 'Preparing reading copy… ' + done + ' / ' + total + ' pages';
      }
    });
    if (controller.signal.aborted || exportJob !== controller) return;
    const base = currentBook.name.replace(/[\x00-\x1f<>:"/\\|?*]/g, ' ').trim() || 'folio';
    const filename = base + ' reading copy.html';
    const receiver = window.webkit?.messageHandlers?.saveReadingCopy;
    if (window.folioNative && receiver) {
      const html = await blob.text();
      if (controller.signal.aborted || exportJob !== controller) return;
      setExportStatus('Choose where to save the reading copy.');
      const result = await receiver.postMessage({ filename, html });
      if (exportJob === controller) setExportStatus(result === 'cancelled' ? '' : 'Reading copy saved.');
    } else {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setExportStatus('Reading copy downloaded.');
    }
  } catch {
    if (exportJob === controller && !controller.signal.aborted) {
      setExportStatus('Folio could not save the reading copy.');
    }
  } finally {
    if (exportJob === controller) {
      exportJob = null;
      if (controller.signal.aborted) setExportStatus('');
      updateControls();
    }
  }
}

get('save-copy').addEventListener('click', saveReadingCopy);
get('open-pdf').addEventListener('click', () => fileInput.click());
get('open-demo').addEventListener('click', () => openDocument());
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  fileInput.value = '';
  if (file) openDocument(file);
});
get('page-prev').addEventListener('click', () => goToPage(pageNumber - 1));
get('page-next').addEventListener('click', () => goToPage(pageNumber + 1));
get('page-jump').addEventListener('submit', event => {
  event.preventDefault();
  goToPage(Number(pageInput.value));
  pageInput.blur();
});
pageInput.addEventListener('blur', () => goToPage(Number(pageInput.value || pageNumber)));
pageInput.addEventListener('focus', () => pageInput.select());
get('bionic').addEventListener('change', event => {
  bionic = event.target.value;
  savePreferences();
  updateControls();
  showPage();
});
get('theme-toggle').addEventListener('click', () => {
  theme = theme === 'dark' ? 'ivory' : 'dark';
  savePreferences();
  updateControls();
});
get('focus-mode').addEventListener('click', () => {
  resume.capture();
  focus = !focus;
  savePreferences();
  updateControls();
  resume.restore();
  if (sheet.dataset.original === 'true') showPage();
});
get('size-down').addEventListener('click', () => setFontSize(fontSize - 2));
get('size-up').addEventListener('click', () => setFontSize(fontSize + 2));
for (const button of modeButtons) {
  button.addEventListener('click', () => setMode(button.dataset.mode));
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && focus) {
    resume.capture();
    focus = false;
    savePreferences();
    updateControls();
    resume.restore();
    if (sheet.dataset.original === 'true') showPage();
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target.closest('input, button, [contenteditable], select, textarea')) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    goToPage(pageNumber + (event.key === 'ArrowLeft' ? -1 : 1));
  }
});

const overlay = get('drop-overlay');
let dragDepth = 0;
function containsFiles(event) {
  return event.dataTransfer?.types.includes('Files');
}
document.addEventListener('dragenter', event => {
  if (!containsFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  overlay.hidden = false;
});
document.addEventListener('dragover', event => {
  if (!containsFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', event => {
  if (!containsFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  overlay.hidden = !dragDepth;
});
document.addEventListener('drop', event => {
  if (!containsFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  const files = [...event.dataTransfer.files];
  const file = files.find(item => item.type === 'application/pdf' || /\.pdf$/i.test(item.name));
  if (file) openDocument(file);
  else setNotice('Choose a PDF file.');
});

let resizeTimer;
let pageWidth = sheet.clientWidth;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const nextWidth = sheet.clientWidth;
    if (sheet.dataset.original === 'true' && nextWidth !== pageWidth) showPage();
    pageWidth = nextWidth;
  }, 125);
});

function resetEmptyDocument() {
  if (book) return;
  get('doc-kind').textContent = 'Document';
  get('book-title').textContent = 'Choose a PDF';
  get('open-demo').hidden = false;
  sheet.setAttribute('aria-busy', 'false');
  setStatus('Open a PDF to start reading.');
}

const clearHistory = get('clear-history');
const historyStatus = get('history-status');
const confirmation = document.createElement('div');
confirmation.className = 'history-confirmation';
confirmation.hidden = true;
const historyPrompt = document.createElement('p');
historyPrompt.textContent = 'Clear recent filenames, page positions and paragraph marks on this device? Your kept PDFs and reading settings will stay available.';
const confirmClear = document.createElement('button');
confirmClear.type = 'button';
confirmClear.className = 'quiet-button';
confirmClear.textContent = 'Clear history';
const cancelClear = document.createElement('button');
cancelClear.type = 'button';
cancelClear.className = 'quiet-button';
cancelClear.textContent = 'Cancel';
confirmation.append(historyPrompt, cancelClear, ' ', confirmClear);
clearHistory.after(confirmation);
function endConfirmation() {
  confirmation.hidden = true;
  clearHistory.hidden = false;
  clearHistory.focus();
}
clearHistory.addEventListener('click', () => {
  historyStatus.textContent = '';
  clearHistory.hidden = true;
  confirmation.hidden = false;
  cancelClear.focus();
});
cancelClear.addEventListener('click', endConfirmation);
confirmClear.addEventListener('click', () => {
  try {
    resume.clearHistory();
    resetEmptyDocument();
    historyStatus.textContent = 'Reading history cleared on this device.';
  } catch {
    historyStatus.textContent = 'Could not clear reading history. Check your browser storage settings.';
  }
  endConfirmation();
});
get('help-dialog').addEventListener('close', () => {
  clearHistory.hidden = false;
  confirmation.hidden = true;
  historyStatus.textContent = '';
});
window.addEventListener('storage', event => {
  if (event.key === 'folio.history-cleared') resetEmptyDocument();
});

async function startReader() {
  updateControls();
  updateAids();
  const isCurrent = () => uploadSequence === 0;
  let previous = 'empty';
  try {
    previous = await resume.startup(isCurrent);
  } catch {
    // Browsers with storage disabled can still open local files.
  }
  if (!isCurrent()) return;
  if (previous !== 'reselect') {
    if (previous === 'empty') openDocument();
    return;
  }
  const last = resume.lastDocument();
  get('doc-kind').textContent = 'Last document';
  get('book-title').textContent = last?.name || 'Continue reading';
  get('open-demo').hidden = false;
  sheet.setAttribute('aria-busy', 'false');
  setStatus('Choose the same PDF to return to your saved place.');

}

startReader();

startOfflineStatus(get('offline-status'));
