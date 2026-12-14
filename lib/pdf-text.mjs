/**
 * Best-effort text from a digital estimate PDF.
 *
 * Reads uncompressed and FlateDecode content streams and pulls literal
 * strings out of Tj / TJ operators. Scanned pages have no text layer;
 * callers fall back to Gemini for those. This is not a PDF renderer.
 */

import { inflateRawSync } from 'node:zlib';

const MAX_STREAM = 8 * 1024 * 1024;
const MAX_TEXT = 200_000;

export function extractPdfText(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  if (buf.length < 5) return '';
  const header = new TextDecoder('latin1').decode(buf.subarray(0, 5));
  if (header !== '%PDF-') return '';
  const latin = new TextDecoder('latin1').decode(buf);
  if (/\/Encrypt\b/.test(latin.slice(0, 4000))) return '';

  let text = '';
  const streamRe = /stream\r?\n/g;
  let match;
  let streams = 0;
  while ((match = streamRe.exec(latin)) && streams < 40 && text.length < MAX_TEXT) {
    streams++;
    const start = match.index + match[0].length;
    const end = latin.indexOf('endstream', start);
    if (end === -1) break;
    const dictStart = latin.lastIndexOf('<<', match.index);
    const dict = dictStart === -1 ? '' : latin.slice(dictStart, match.index);
    if (/\/Subtype\s*\/Image/.test(dict)) {
      streamRe.lastIndex = end + 9;
      continue;
    }
    let raw = latin.slice(start, end);
    if (raw.endsWith('\r\n')) raw = raw.slice(0, -2);
    else if (raw.endsWith('\n') || raw.endsWith('\r')) raw = raw.slice(0, -1);
    let decoded = raw;
    if (/FlateDecode/.test(dict)) {
      try {
        const inflated = inflateRawSync(Buffer.from(raw, 'latin1'), { maxOutputLength: MAX_STREAM });
        decoded = new TextDecoder('latin1').decode(inflated);
      } catch {
        streamRe.lastIndex = end + 9;
        continue;
      }
    }
    text += `${stringsFromContent(decoded)}\n`;
    streamRe.lastIndex = end + 9;
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);
}

function stringsFromContent(content) {
  const parts = [];
  const re = /\((?:\\.|[^\\)])*\)\s*Tj|\[(?:\s*\((?:\\.|[^\\)])*\)\s*-?\d*\.?\d*\s*)+\]\s*TJ/g;
  let match;
  while ((match = re.exec(content))) {
    const chunk = match[0];
    const literals = chunk.match(/\((?:\\.|[^\\)])*\)/g) ?? [];
    const words = literals.map(literal => decodePdfLiteral(literal.slice(1, -1))).filter(Boolean);
    if (words.length) parts.push(words.join(' '));
  }
  if (parts.length === 0) {
    const loose = content.match(/\((?:\\.|[^\\)]){2,}\)/g) ?? [];
    for (const literal of loose.slice(0, 400)) {
      const decoded = decodePdfLiteral(literal.slice(1, -1)).trim();
      if (decoded.length >= 2) parts.push(decoded);
    }
  }
  return parts.join('\n');
}

function decodePdfLiteral(body) {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = body[++i];
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next >= '0' && next <= '7') {
      let oct = next;
      for (let k = 0; k < 2 && body[i + 1] >= '0' && body[i + 1] <= '7'; k++) oct += body[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (next !== undefined) out += next;
  }
  return out;
}
