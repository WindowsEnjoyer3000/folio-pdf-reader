function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
}

function joinText(left, right) {
  if (!left || !right || /\s$/u.test(left) || /^\s/u.test(right)) return left + right;
  return left + ' ' + right;
}

function streamParagraphs(items) {
  const paragraphs = [];
  let current = '';
  for (const item of items) {
    if (!item.str.trim() && item.hasEOL) {
      if (current.trim()) paragraphs.push(current.trim());
      current = '';
    } else {
      current = joinText(current, item.str);
      if (item.hasEOL && current) current += ' ';
    }
  }
  if (current.trim()) paragraphs.push(current.trim());
  return paragraphs;
}

function lineFromRuns(runs, y) {
  let text = '';
  let end = runs[0].x;
  for (const run of runs) {
    const gap = run.x - end;
    text = gap > Math.max(0.7, run.size * 0.12) ? joinText(text, run.text) : text + run.text;
    end = Math.max(end, run.end);
  }
  return { text: text.trim(), y, x: runs[0].x, end, size: median(runs.map(run => run.size)) };
}

function assembleParagraphs(lines, size) {
  if (!lines.length) return [];
  const spacings = lines.slice(1).map((line, i) => line.y - lines[i].y)
    .filter(gap => gap >= size * 0.7 && gap <= size * 1.65);
  const leading = median(spacings) || size * 1.2;
  const left = Math.min(...lines.map(line => line.x));
  const right = Math.max(...lines.map(line => line.end));
  const paragraphs = [];
  let current = '';
  let last;
  for (const line of lines) {
    const newParagraph = last && (
      line.y - last.y > Math.max(leading * 1.42, size * 1.6) ||
      Math.abs(line.size - last.size) > size * 0.25 ||
      (line.x - left > size * 0.8 && line.x - last.x > size * 0.65) ||
      (/^[•▪◦‣]\s|^(?:\d{1,2}|[a-z])[.)]\s/iu.test(line.text) && line.x - left < size) ||
      (right - last.end > size * 2.8 && /[.!?][”’"')\]]*$/u.test(last.text) &&
        /^[“"'(]?[A-Z]/u.test(line.text) && right - left > size * 16)
    );
    if (newParagraph) {
      paragraphs.push(current);
      current = '';
    }
    // Keep the printed hyphen and reconnect a probable word split at the line break.
    current = /\p{L}[-\u00AD]$/u.test(current) && /^\p{Ll}/u.test(line.text)
      ? current + line.text
      : joinText(current, line.text);
    last = line;
  }
  if (current) paragraphs.push(current);
  return paragraphs;
}

export function paragraphsFromPage(items, viewport) {
  const source = items.filter(item => typeof item.str === 'string');
  const fallback = () => ({ paragraphs: streamParagraphs(source), uncertain: true });
  const visible = [];
  for (const item of source) {
    if (item.str.trim()) {
      visible.push({ ...item });
      continue;
    }
    const previous = visible.at(-1);
    if (previous?.transform && item.transform && !previous.hasEOL && item.str &&
        (item.width || 0) <= Math.hypot(previous.transform[0], previous.transform[1]) &&
        Math.abs(previous.transform[5] - item.transform[5]) < 0.5 &&
        Math.abs(previous.transform[4] + previous.width - item.transform[4]) < 1) {
      previous.str += item.str;
      previous.width += Math.max(0, item.width || 0);
    }
  }
  if (!visible.length) return { paragraphs: [], uncertain: false };
  const transform = viewport?.transform ?? [1, 0, 0, -1, 0, 0];
  const [a, b, c, d, e, f] = transform;
  const scale = Math.hypot(a, b);
  if (!scale || ![a, b, c, d, e, f].every(Number.isFinite)) return fallback();
  const runs = [];
  for (const item of visible) {
    const [ia, ib, ic, id, ix, iy] = item.transform ?? [];
    const horizontal = a * ia + c * ib;
    const vertical = b * ia + d * ib;
    const size = Math.hypot(a * ic + c * id, b * ic + d * id);
    const x = a * ix + c * iy + e;
    const y = b * ix + d * iy + f;
    const width = item.width * scale;
    if (item.dir === 'rtl' || item.dir === 'ttb' ||
        ![x, y, width, size, horizontal, vertical].every(Number.isFinite) ||
        width <= 0 || size <= 0 || horizontal <= 0 || Math.abs(vertical) > horizontal * 0.12) {
      return fallback();
    }
    runs.push({ text: item.str, x, y, end: x + width, size });
  }
  const size = median(runs.map(run => run.size));
  const rows = [];
  for (const run of runs.sort((first, second) => first.y - second.y)) {
    const row = rows.at(-1);
    if (row && run.y - row.y < size * 0.42) row.runs.push(run);
    else rows.push({ y: run.y, runs: [run] });
  }
  const width = viewport?.width || Math.max(...runs.map(run => run.end));
  const candidates = [];
  let wideGapRows = 0;
  for (const row of rows) {
    row.runs.sort((first, second) => first.x - second.x);
    let end = row.runs[0].end;
    let gaps = 0;
    for (const run of row.runs.slice(1)) {
      if (run.x < end - size * 0.6 && run.size >= size * 0.75) return fallback();
      if (run.x - end > Math.max(size * 1.8, width * 0.032)) {
        gaps++;
        if (run.x > width * 0.35 && run.x < width * 0.68) candidates.push({ end, x: run.x });
      }
      end = Math.max(end, run.end);
    }
    if (gaps > 1) return fallback();
    wideGapRows += Number(gaps > 0);
  }
  if (!wideGapRows) {
    const lines = rows.map(row => lineFromRuns(row.runs, row.y));
    const center = width * 0.5;
    const left = lines.filter(line => line.end < center);
    const right = lines.filter(line => line.x > center);
    // Staggered columns have few or no shared baselines. Require both sides
    // to span a common vertical band and share a meaningful horizontal gutter.
    if (left.length >= 2 && right.length >= 2 &&
        Math.min(left.at(-1).y, right.at(-1).y) - Math.max(left[0].y, right[0].y) > size &&
        Math.min(...right.map(line => line.x)) - Math.max(...left.map(line => line.end)) > size * 1.8) {
      if (left.length + right.length !== lines.length) return fallback();
      return { paragraphs: [...assembleParagraphs(left, size), ...assembleParagraphs(right, size)], uncertain: false };
    }
    return { paragraphs: assembleParagraphs(lines, size), uncertain: false };
  }
  if (candidates.length < 2 || candidates.length !== wideGapRows) return fallback();
  const gutterLeft = Math.max(...candidates.map(gap => gap.end));
  const gutterRight = Math.min(...candidates.map(gap => gap.x));
  if (gutterRight - gutterLeft < size * 1.4) return fallback();
  const split = (gutterRight + gutterLeft) / 2;
  const left = [];
  const right = [];
  const spanning = [];
  for (const row of rows) {
    if (row.runs.some(run => run.x < split && run.end > split)) {
      spanning.push(lineFromRuns(row.runs, row.y));
      continue;
    }
    const leftRuns = row.runs.filter(run => run.x < split);
    const rightRuns = row.runs.filter(run => run.x >= split);
    if (leftRuns.length) left.push(lineFromRuns(leftRuns, row.y));
    if (rightRuns.length) right.push(lineFromRuns(rightRuns, row.y));
  }
  if (!left.length || !right.length) return fallback();
  const top = Math.min(left[0].y, right[0].y);
  const bottom = Math.max(left.at(-1).y, right.at(-1).y);
  if (spanning.some(line => line.y > top && line.y < bottom)) return fallback();
  const groups = [spanning.filter(line => line.y < top), left, right, spanning.filter(line => line.y > bottom)];
  return { paragraphs: groups.flatMap(lines => assembleParagraphs(lines, size)), uncertain: false };
}

// Promote only a whole, unique paragraph that the PDF draws as a single
// conspicuously larger text run. Ambiguous text and OCR keep normal styling.
export function analyzePage(items, viewport) {
  const result = paragraphsFromPage(items, viewport);
  const headings = new Set();
  if (result.uncertain || result.paragraphs.length < 2) return { ...result, headings };
  const runs = items.filter(item => item.str?.trim() && item.height > 0);
  const bySize = [...runs].sort((a, b) => a.height - b.height);
  const halfway = bySize.reduce((sum, item) => sum + item.str.length, 0) / 2;
  let length = 0;
  const body = bySize.find(item => (length += item.str.length) >= halfway);
  if (!body) return { ...result, headings };
  const duplicates = new Set();
  const seen = new Set();
  for (const paragraph of result.paragraphs) {
    if (seen.has(paragraph)) duplicates.add(paragraph);
    seen.add(paragraph);
  }
  for (const run of runs) {
    const text = run.str.trim();
    if (run.height >= body.height * 1.3 && text.length <= 120 && /[a-z]/i.test(text)
        && seen.has(text) && !duplicates.has(text)) headings.add(text);
  }
  return { ...result, headings };
}

const abbreviation = /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|cf|fig|no|vol|pp?|eds?|[a-z])\.$|\b(?:[a-z]\.){2,}$/iu;
const sentenceStart = /^[“‘"'(]?[A-Z0-9]/u;
const subordinate = /^(?:only\s+if|even\s+(?:if|though)|because(?!\s+of\b)|unless|provided\s+that|assuming\s+that)\b/iu;
const dependentAfterComma = /^(?:although|whereas|if|which\s+(?:means|implies))\b/iu;
const coordinator = /^(?:and|but)\b/iu;

export function formatParagraph(text, density = 'light') {
  if (!text) return [];
  const structured = density === 'structured';
  const parts = [];
  let start = 0;
  let depth = 0;
  const brackets = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  let quote = '';
  let asideDepth = null;
  const split = (end, nextDepth) => {
    if (end > start) parts.push({ text: text.slice(start, end), depth });
    start = end;
    depth = nextDepth;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote && char === quote &&
        (!/['’]/u.test(quote) || !/\p{L}/u.test(text[i + 1] ?? ''))) {
      quote = '';
      // The closing mark belongs to the quoted sentence. Resume at the ordinary
      // sentence boundary only when the text following it starts a new sentence.
      if (!brackets.length && /[.!?]/u.test(text[i - 1] ?? '') &&
          /\s/u.test(text[i + 1] ?? '') && sentenceStart.test(text.slice(i + 1).trimStart()) &&
          !abbreviation.test(text.slice(start, i))) split(i + 1, 0);
      continue;
    }
    if (quote) continue;
    const opensQuote = i === 0 || /[\s([{]/u.test(text[i - 1]);
    const straightSingleQuote = opensQuote && char === "'" && /'(?![\p{L}\p{M}])/u.test(text.slice(i + 1));
    if (char === '“' || (opensQuote && (/["‘]/u.test(char) || straightSingleQuote))) {
      quote = char === '“' ? '”' : char === '‘' ? '’' : char;
      continue;
    }
    if (structured && !brackets.length && /\s/u.test(text[i - 1] ?? '') &&
        /[a-z(]/iu.test(char)) {
      const before = text.slice(start, i).trimEnd();
      const next = text.slice(i);
      if (before.trim().length >= 16) {
        const dependent = next.match(subordinate) ?? (before.endsWith(',') ? next.match(dependentAfterComma) : null);
        // A coordinator following a dependent clause has ambiguous scope. Keep
        // it attached rather than inventing a visual relationship.
        const parallel = before.endsWith(',') && depth === 0 ? next.match(coordinator) : null;
        const cue = dependent ?? parallel;
        const following = cue && next.slice(cue[0].length).match(/^\s+([^.!?;:]+)/u);
        const meaningful = cue?.[0].toLowerCase() === 'and'
          ? before.length >= 30 && following?.[1].trim().length >= 20
          : following?.[1].trim().length >= 9;
        if (meaningful) {
          split(i - 1, dependent ? 1 : 0);
        } else if (char === '(' && /^\([^()]{16,}\)/u.test(next) &&
            !/^\(\s*(?:cf\.|e\.g\.|i\.e\.|pp?\.|fig\.|\d)/iu.test(next)) {
          asideDepth = depth;
          split(i - 1, depth + 1);
        }
      }
    }
    if (Object.hasOwn(pairs, char)) brackets.push(pairs[char]);
    else if (char === brackets.at(-1)) {
      brackets.pop();
      if (!brackets.length && asideDepth !== null) {
        const punctuation = text.slice(i + 1).match(/^[,;:.!?]+/u)?.[0] ?? '';
        let resume = i + 1 + punctuation.length;
        if (!text.slice(resume).trim()) resume = text.length;
        split(resume, /[.!?;:]$/u.test(punctuation) ? 0 : asideDepth);
        asideDepth = null;
        i = resume - 1;
        continue;
      }
    }
    if (brackets.length || !/[.!?;:]/u.test(char) || !/\s/u.test(text[i + 1] ?? '')) continue;
    const next = text.slice(i + 1).trimStart();
    if (!next) continue;
    const clause = char === ';' || char === ':';
    const candidate = text.slice(start, i + 1);
    if (char === '.' && (abbreviation.test(candidate) || candidate.endsWith('..'))) continue;
    if (clause ? (!structured || candidate.trim().length < 22 || next.length < 12)
      : !sentenceStart.test(next)) continue;
    // Semicolons and colons provide useful breaks but do not by themselves
    // tell us whether the next clause is logically subordinate.
    split(i + 1, 0);
  }
  if (start < text.length) parts.push({ text: text.slice(start), depth });
  return parts;
}

const cues = /(?<quote>“[^”\r\n]+”|(?<!\p{L})"[^"\r\n]+"|‘(?:[^’\r\n]|’(?=\p{L}))+’(?!\p{L}))|(?<![\p{L}\p{N}_])(?<!\p{L}['’])(?:(?<number>[+-]?\d+(?:[.,:/–-]\d+)*(?:%|st|nd|rd|th)?)|(?<negative>no\s+longer|neither|nor|never|not|cannot|no|without|[\p{L}]+n['’]t)|(?<conditional>(?:only|even)\s+if|(?:provided|assuming)\s+that|unless|if)|(?<cue>on\s+the\s+other\s+hand|for\s+(?:example|instance)|in\s+(?:contrast|other\s+words|particular|short)|as\s+a\s+result|even\s+though|at\s+(?:least|most)|to\s+some\s+extent|however|therefore|although|nevertheless|nonetheless|consequently|because|whereas|despite|instead|otherwise|thus|hence|possibly|probably|typically|generally|but|yet))(?![\p{L}\p{N}_]|['’]\p{L})/giu;

export function highlightParts(text) {
  const parts = [];
  let start = 0;
  for (const match of text.matchAll(cues)) {
    if (match.index > start) parts.push({ text: text.slice(start, match.index), kind: 'plain' });
    const kind = Object.keys(match.groups).find(group => match.groups[group] !== undefined);
    parts.push({ text: match[0], kind });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start), kind: 'plain' });
  return parts;
}
