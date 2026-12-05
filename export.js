import { wordPrefixes } from './bionic.js';
import { formatParagraph, highlightParts, analyzePage } from './engine.js';

const stylesheet = `
  :root { color-scheme: light; --paper: #fcf8ee; --ink: #23281e; --muted: #555d50; --rule: #cecfc0;
    --cue: #24543f; --negative: #803b30; --conditional: #6b481d; --number: #365587; --quote: #6b3f78; }
  :root[data-theme="dark"] { color-scheme: dark; --paper: #212a24; --ink: #edeadf; --muted: #bdc3b4; --rule: #51594d;
    --cue: #a9d1b6; --negative: #ffac9a; --conditional: #efc587; --number: #acbfee; --quote: #d7ade1; }
  * { box-sizing: border-box; }
  body { margin: 0; color: var(--ink); background: var(--paper); font: var(--size)/1.6 Georgia, "Times New Roman", serif; }
  main { max-width: 48rem; margin: auto; padding: 2rem clamp(1rem, 5vw, 3rem); overflow-wrap: anywhere; }
  h1 { font-size: 1.65em; line-height: 1.15; margin: 0 0 1.25em; }
  .page { padding: 1rem 0 1.75rem; border-top: 1px solid var(--rule); }
  h2, .notice { color: var(--muted); font: 0.875rem/1.5 system-ui, sans-serif; }
  h2 { margin: 0 0 1rem; }
  .notice { border-left: 2px solid var(--rule); padding-left: 0.7rem; }
  p { margin: 0 0 1em; }
  .line { display: block; padding-inline-start: calc(var(--depth) * 0.85em); }
  [data-mode="structured"] p:not(.notice) { font-family: "IBM Plex Mono", "SFMono-Regular", Consolas, monospace; }
  [data-mode="structured"] .line { display: grid; grid-template-columns: 2.25em minmax(0, 1fr); padding: 0; }
  [data-mode="structured"] .line-text { border-inline-start: 1px solid var(--rule); padding-inline-start: calc(0.65em + var(--depth) * 0.85em); }
  .gutter { color: var(--muted); padding: 0.35em 0.5em 0 0; text-align: end; user-select: none;
    font: 0.6em/1.6 system-ui, sans-serif; font-variant-numeric: tabular-nums; }
  .cue { color: var(--cue); font-weight: bold; }
  .negative { color: var(--negative); font-weight: bold; text-decoration: underline; text-underline-offset: 0.12em; }
  .conditional { color: var(--conditional); font-weight: bold; }
  .number { color: var(--number); font-variant-numeric: tabular-nums; }
  .quote { color: var(--quote); }
  [data-bionic=on] :is(.conditional,.cue,.negative) { font-weight:400 }
  .word-prefix { font-weight:750 }
  h3 { margin:.25em 0 .65em; font:normal 1.45em/1.2 Georgia,serif; break-after:avoid }
  @media print {
    :root[data-theme] { color-scheme: light; --paper: #fff; --ink: #111; --muted: #333; --rule: #999;
      --cue: #24543f; --negative: #803b30; --conditional: #6b481d; --number: #365587; --quote: #6b3f78; }
    main { max-width: none; padding: 0; }
    .page { padding-bottom: 0; }
    .page + .page { break-before: page; }
    h2 { break-after: avoid; }
    p { widows: 2; orphans: 2; }
  }
`;

const escapeText = text => String(text).replace(/[&<>"]/gu, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[char]);

function exportParagraph(paragraph, mode, nextLine, strength) {
  const words = text => wordPrefixes(text, strength).map(part => part.bold
    ? '<b class="word-prefix">' + escapeText(part.text) + '</b>' : escapeText(part.text)).join('');
  if (mode === 'plain') return '<p>' + words(paragraph) + '</p>';
  const lines = formatParagraph(paragraph, mode).map(({ depth, text }) => {
    const body = highlightParts(text).map(({ kind, text: part }) =>
      kind === 'plain' ? words(part) : '<span class="' + kind + '">' + words(part) + '</span>',
    ).join('');
    const gutter = mode === 'structured' ? '<span class="gutter" aria-hidden="true">' + nextLine() + '</span>' : '';
    return '<span class="line" style="--depth:' + depth + '">' + gutter +
      '<span class="line-text">' + body + '</span></span>';
  });
  return '<p>' + lines.join('') + '</p>';
}

function recognizedParagraphs(value) {
  const candidate = value?.paragraphs ?? value?.text ?? value;
  const paragraphs = typeof candidate === 'string' ? candidate.split(/\r?\n\s*\r?\n/u) : candidate;
  return Array.isArray(paragraphs) ? paragraphs.filter(text => typeof text === 'string' && text.trim()) : [];
}

export async function makeReadingCopy(pdf, {
  title = 'Reading copy',
  mode = 'structured',
  theme = 'ivory',
  fontSize = 22,
  bionic = 'off',
  getRecognized,
  onProgress,
  signal,
} = {}) {
  mode = mode === 'structured' || mode === 'light' ? mode : 'plain';
  theme = theme === 'dark' ? 'dark' : 'ivory';
  const size = Number.isFinite(fontSize) ? Math.min(42, Math.max(12, fontSize)) : 22;
  const heading = escapeText(title);
  const html = [
    '<!doctype html><html lang="en" data-theme="' + theme + '" style="--size:' + size + 'px">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + heading + '</title><style>' + stylesheet + '</style></head>',
    '<body data-bionic="' + (bionic === 'off' ? 'off' : 'on') + '" data-mode="' + mode + '"><main><h1>' + heading + '</h1>',
  ];
  signal?.throwIfAborted();
  for (let number = 1; number <= pdf.numPages; number++) {
    let result = { paragraphs: [], uncertain: false };
    let failed = false;
    let recognized;
    let sourcePage;
    let recognitionFailed = false;
    try {
      sourcePage = await pdf.getPage(number);
      signal?.throwIfAborted();
      const { items } = await sourcePage.getTextContent();
      signal?.throwIfAborted();
      result = analyzePage(items, sourcePage.getViewport({ scale: 1 }));
    } catch {
      signal?.throwIfAborted();
      failed = true;
    }
    if (!result.paragraphs.length && getRecognized) {
      try {
        const cached = await getRecognized(number, sourcePage);
        recognized = recognizedParagraphs(cached);
        if (recognized.length) result = { paragraphs: recognized, uncertain: Boolean(cached?.uncertain) };
      } catch {
        signal?.throwIfAborted();
        recognitionFailed = true;
      }
    }
    signal?.throwIfAborted();
    const pageId = 'page-' + number;
    html.push('<section class="page" id="' + pageId + '" aria-labelledby="' + pageId + '-heading">');
    html.push('<h2 id="' + pageId + '-heading">Page ' + number + '</h2>');
    if (recognized?.length) html.push('<p class="notice">Text recognized with OCR.</p>');
    if (result.uncertain) html.push('<p class="notice">Reading order may be uncertain. Check the original PDF.</p>');
    if (!result.paragraphs.length) {
      const message = recognitionFailed ? 'English OCR could not read this page. See the original PDF.' : failed ? 'Text could not be extracted from this page.' :
        'This page has no selectable text and no saved OCR. See the original PDF.';
      html.push('<p class="notice">' + message + '</p>');
    }
    let line = 0;
    for (const paragraph of result.paragraphs) {
      html.push(result.headings?.has(paragraph)
        ? '<h3>' + escapeText(paragraph) + '</h3>'
        : exportParagraph(paragraph, mode, () => ++line, bionic));
    }
    html.push('</section>');
    onProgress?.(number, pdf.numPages);
    // Let progress render and the cancel event run between pages.
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
  }
  html.push('</main></body></html>');
  return new Blob(html, { type: 'text/html;charset=utf-8' });
}
