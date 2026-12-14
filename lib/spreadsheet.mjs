/**
 * CSV / TSV and a small XLSX reader for uploaded estimates.
 *
 * XLSX is a zip of XML. This reads the first worksheet that actually has
 * rows (inline strings, shared strings, and numbers) and stops there.
 * It is enough for an estimating spreadsheet. It is not a general workbook
 * engine: macros, charts, and passworded files are rejected.
 */

import { inflateRawSync } from 'node:zlib';

const MAX_ENTRY_BYTES = 20 * 1024 * 1024;

export function detectDelimiter(text) {
  const sample = String(text ?? '').slice(0, 8000);
  const commas = (sample.match(/,/g) ?? []).length;
  const tabs = (sample.match(/\t/g) ?? []).length;
  const semis = (sample.match(/;/g) ?? []).length;
  if (tabs > commas && tabs >= semis) return '\t';
  if (semis > commas && semis > 2) return ';';
  return ',';
}

/** RFC-style delimited text. Quotes may contain the delimiter and newlines. */
export function parseDelimited(text, delimiter = ',') {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += c;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      continue;
    }
    if (c === delimiter) {
      row.push(cell);
      cell = '';
      continue;
    }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some(value => value.trim() !== '')) rows.push(row);
      row = [];
      continue;
    }
    cell += c;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some(value => value.trim() !== '')) rows.push(row);
  }
  return rows;
}

function u16(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8);
}

function u32(buf, offset) {
  return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
}

function inflateRaw(data) {
  if (data.byteLength > MAX_ENTRY_BYTES) {
    throw new Error('Spreadsheet entry is too large');
  }
  const out = inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}

/**
 * Local-file entries of a zip. Central-directory records stop the scan.
 * @param {Uint8Array} bytes
 * @returns {Map<string, Uint8Array>}
 */
export function readZip(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = u32(buf, offset);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50) break;
    const flags = u16(buf, offset + 6);
    const method = u16(buf, offset + 8);
    let compSize = u32(buf, offset + 18);
    const nameLen = u16(buf, offset + 26);
    const extraLen = u16(buf, offset + 28);
    const nameStart = offset + 30;
    const name = new TextDecoder('utf-8').decode(buf.subarray(nameStart, nameStart + nameLen));
    let dataStart = nameStart + nameLen + extraLen;
    if ((flags & 0x8) !== 0 && compSize === 0) {
      const next = findNextSignature(buf, dataStart);
      compSize = Math.max(0, next - dataStart);
    }
    if (dataStart + compSize > buf.length) {
      throw new Error('Spreadsheet archive is truncated');
    }
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = compressed;
    else if (method === 8) data = inflateRaw(compressed);
    else throw new Error(`Unsupported spreadsheet compression (method ${method}). Save the file as CSV.`);
    if (name && !name.endsWith('/')) files.set(name.replace(/\\/g, '/'), data);
    offset = dataStart + compSize;
    if ((flags & 0x8) !== 0 && u32(buf, offset) === 0x08074b50) offset += 16;
  }
  if (files.size === 0) throw new Error('Spreadsheet archive has no files');
  return files;
}

function findNextSignature(buf, from) {
  for (let i = from; i + 4 <= buf.length; i++) {
    const sig = u32(buf, i);
    if (sig === 0x04034b50 || sig === 0x02014b50 || sig === 0x08074b50) return i;
  }
  return buf.length;
}

function decodeXml(value) {
  return String(value).replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (_match, ent) => {
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent === 'amp') return '&';
    if (ent[1] === 'x' || ent[1] === 'X') return safeCodePoint(parseInt(ent.slice(2), 16));
    return safeCodePoint(Number(ent.slice(1)));
  });
}

function safeCodePoint(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function xmlText(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

function sharedStrings(xml) {
  const out = [];
  const blocks = xml.split(/<si\b[^>]*>/i).slice(1);
  for (const block of blocks) {
    const body = block.split(/<\/si>/i)[0] ?? '';
    const texts = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map(match => decodeXml(match[1]));
    out.push(texts.join(''));
  }
  return out;
}

function columnIndex(cellRef) {
  const letters = String(cellRef ?? '').match(/^[A-Z]+/i)?.[0] ?? '';
  let index = 0;
  for (const ch of letters.toUpperCase()) index = index * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, index - 1);
}

function rowNumber(cellRef, fallback) {
  const n = Number(String(cellRef ?? '').match(/\d+$/)?.[0]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseSheetXml(xml, strings) {
  const byRow = new Map();
  let maxCol = 0;
  const cells = xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi);
  for (const match of cells) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const ref = attrs.match(/\br="([^"]+)"/i)?.[1] ?? '';
    const type = attrs.match(/\bt="([^"]+)"/i)?.[1] ?? '';
    const row = rowNumber(ref, 1);
    const col = columnIndex(ref);
    if (col > 80 || row > 20000) continue;
    let value = '';
    if (type === 'inlineStr' || /<is\b/i.test(inner)) {
      value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map(item => decodeXml(item[1])).join('');
    } else {
      const raw = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1] ?? '';
      const text = decodeXml(raw).trim();
      if (type === 's') value = strings[Number(text)] ?? '';
      else if (type === 'b') value = text === '1' ? 'TRUE' : 'FALSE';
      else if (type === 'e') value = '';
      else value = text;
    }
    if (!byRow.has(row)) byRow.set(row, new Map());
    byRow.get(row).set(col, value);
    if (col > maxCol) maxCol = col;
  }
  const rowNums = [...byRow.keys()].sort((a, b) => a - b);
  return rowNums.map(rowNum => {
    const cols = byRow.get(rowNum);
    const line = [];
    for (let col = 0; col <= maxCol; col++) line.push(cols.get(col) ?? '');
    return line;
  }).filter(line => line.some(cell => String(cell).trim() !== ''));
}

function worksheetNames(files) {
  return [...files.keys()]
    .filter(name => /xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** First non-empty worksheet as a grid of strings. */
export function readXlsxRows(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
    throw new Error('This is an old .xls workbook. Save it as .xlsx or CSV and upload that.');
  }
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error('This file is not an .xlsx spreadsheet.');
  }
  const files = readZip(buf);
  const sheets = worksheetNames(files).slice(0, 8);
  if (sheets.length === 0) throw new Error('Spreadsheet has no worksheet. Save it as CSV and upload that.');
  const sharedName = [...files.keys()].find(name => /xl\/sharedStrings\.xml$/i.test(name));
  const strings = sharedName ? sharedStrings(xmlText(files.get(sharedName))) : [];
  let best = [];
  for (const name of sheets) {
    const rows = parseSheetXml(xmlText(files.get(name)), strings);
    if (rows.length > best.length) best = rows;
  }
  if (best.length === 0) throw new Error('Spreadsheet worksheet is empty.');
  return best;
}
