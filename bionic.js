export function wordPrefixes(text, strength) {
  if (strength === 'off') return [{ text, bold: false }];
  const spans = [];
  let end = 0;
  for (const match of text.matchAll(/(?:\p{L}\p{M}*)+(?:['’](?:\p{L}\p{M}*)+)*/gu)) {
    const letters = match[0].match(/['’]?\p{L}\p{M}*/gu);
    const count = Math.min(letters.length === 1 ? 1 : letters.length - 1,
      Math.ceil(letters.length * (strength === 'strong' ? 0.65 : 0.42)));
    const prefix = letters.slice(0, count).join('');
    if (match.index > end) spans.push({ text: text.slice(end, match.index), bold: false });
    spans.push({ text: prefix, bold: true });
    const suffix = match[0].slice(prefix.length);
    if (suffix) spans.push({ text: suffix, bold: false });
    end = match.index + match[0].length;
  }
  if (end < text.length) spans.push({ text: text.slice(end), bold: false });
  return spans;
}
