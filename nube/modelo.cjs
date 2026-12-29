'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const HEADERS = ['ARTICULO', 'TITULO', 'AUTOR', 'EDITORIAL', 'SIGNATURA', 'ESTANTERIA', 'BALDA', 'ESTADO', 'F_ENTRADA', 'F_SALIDA', 'OBSERVACIONES', 'ID_WEB', 'PAGINAS', 'SINOPSIS', 'GENERO', 'FECHA_PUBLICACION', 'PORTADAS', 'CONTRAPORTADAS', 'INFO_ARCHIVO'];
const FIELDS = ['articulo', 'titulo', 'autor', 'editorial', 'signatura', 'estanteria', 'balda', 'estado', 'fechaEntrada', 'fechaSalida', 'observaciones', 'id', 'paginas', 'sinopsis', 'genero', 'fechaPublicacion', 'portadas', 'contraportadas', 'infoArchivo'];
const SHEET_FIELDS = FIELDS.slice(0, 11);
const EXTRA_FIELDS = FIELDS.slice(12);
const ESTADOS = ['', 'Disponible', 'Prestado', 'Donado'];
const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const keyTitle = s => norm(s).replace(/^(el|la|los|las|un|una|unos|unas) /, '').replace(/ (el|la|los|las|un|una|unos|unas)$/, '');
function error(message, status = 400) { return Object.assign(new Error(message), { status }); }
function safeName(s) { return typeof s === 'string' && s.length > 0 && s.length < 240 && !/[\\/\x00-\x1f]/.test(s) && s !== '.' && s !== '..'; }
function text(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (v && typeof v === 'object') return text(v.result ?? v.text ?? (v.richText || []).map(x => x.text).join(''));
  return String(v ?? '').trim();
}
function date(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 86400000).toISOString().slice(0, 10);
  return text(v);
}
function names(v) {
  let list = v;
  if (!Array.isArray(list)) { try { list = JSON.parse(v || '[]'); } catch { list = v ? [v] : []; } }
  return [...new Set((Array.isArray(list) ? list : []).filter(safeName))];
}
function cleanBook(input, { partial = false } = {}) {
  const out = {};
  for (const f of FIELDS.filter(f => !['id', 'articulo'].includes(f))) {
    if (partial && !Object.hasOwn(input, f)) continue;
    out[f] = ['portadas', 'contraportadas'].includes(f) ? names(input[f]) : text(input[f]).slice(0, f === 'sinopsis' ? 24000 : 8000);
  }
  if (Object.hasOwn(out, 'titulo') && !out.titulo) throw error('El título es obligatorio.');
  if (Object.hasOwn(out, 'estado') && !ESTADOS.includes(out.estado)) throw error('Estado no válido.');
  if (out.infoArchivo && !safeName(out.infoArchivo)) throw error('Nombre de documento no válido.');
  return out;
}
function detectSchema(headerRow) {
  if (!Array.isArray(headerRow) || !headerRow.length) return null;
  if (HEADERS.every((h, i) => norm(headerRow[i]) === norm(h))) return 'full';
  if (HEADERS.slice(0, 11).every((h, i) => norm(headerRow[i]) === norm(h))) return 'excel';
  return null;
}
function rowToBook(row, rowNumber) {
  const data = Object.fromEntries(FIELDS.map((f, i) => [f, row[i] ?? '']));
  data.titulo = text(data.titulo);
  if (!data.titulo || norm(data.titulo) === 'titulo') return null;
  if (text(data.articulo) && !/^(el|la|los|las|un|una|unos|unas|the)\s/i.test(data.titulo)) data.titulo = text(data.articulo) + ' ' + data.titulo;
  data.estado = ESTADOS.find(s => s && norm(data.estado).startsWith(norm(s))) || '';
  data.fechaEntrada = date(data.fechaEntrada); data.fechaSalida = date(data.fechaSalida);
  const libro = cleanBook(data);
  return { ...libro, id: text(data.id), fila: rowNumber };
}
function rowsToBooks(rows, requireIds = true) {
  if (!Array.isArray(rows) || !rows.length) throw error('La hoja no tiene cabecera.');
  if (requireIds === 'auto') {
    const schema = detectSchema(rows[0]);
    if (!schema) throw error('La hoja debe tener las columnas A:K del Excel (ARTICULO, TITULO, AUTOR, EDITORIAL, SIGNATURA, ESTANTERIA, BALDA, ESTADO, F. ENTRADA, F. SALIDA, OBSERVACIONES) o las 19 columnas A:S.');
    if (schema === 'excel') {
      return rows.slice(1).map((r, i) => rowToBook(Array.isArray(r) ? r.slice(0, 11) : [], i + 2)).filter(Boolean).map(b => ({ ...b, id: 'r' + b.fila }));
    }
  } else if (requireIds && HEADERS.some((h, i) => norm(rows[0][i]) !== norm(h))) {
    throw error('La hoja debe usar las 19 columnas de la plantilla de la nube (A:S), con ID_WEB en L. Ejecuta npm run nube:preparar.');
  }
  const seen = new Set();
  return rows.slice(1).map((r, i) => rowToBook(r, i + 2)).filter(Boolean).map(b => {
    if (!b.id && !requireIds) b.id = crypto.randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(b.id)) throw error('Hay una fila sin ID_WEB válido. Prepara el Excel antes de conectarlo.');
    if (seen.has(b.id)) throw error('ID_WEB duplicado: cada ejemplar debe tener un ID distinto.');
    seen.add(b.id); return b;
  });
}
function splitTitle(titulo) {
  const t = text(titulo);
  const m = t.match(/^(El|La|Los|Las|Un|Una|Unos|Unas|The)\s+(.+)$/i);
  return m ? [m[1], m[2]] : ['', t];
}
function bookToRow(book) {
  const [articulo, titulo] = splitTitle(book.titulo);
  return FIELDS.map(f => f === 'articulo' ? articulo : f === 'titulo' ? titulo : ['portadas', 'contraportadas'].includes(f) ? JSON.stringify(book[f] || []) : text(book[f]));
}
function revision(book) {
  return crypto.createHash('sha256').update(JSON.stringify(bookToRow(book))).digest('hex').slice(0, 24);
}
async function readExcel(buffer) {
  // Reject ZIP bombs before ExcelJS decompresses large worksheet/shared-string parts.
  if (buffer.length > 20 * 1024 * 1024) throw error('El Excel supera 20 MB.');
  if (buffer.length < 22) throw error('El archivo no es un Excel .xlsx válido.');
  let p = buffer.length - 22;
  while (p >= Math.max(0, buffer.length - 65557) && buffer.readUInt32LE(p) !== 0x06054b50) p--;
  if (p < Math.max(0, buffer.length - 65557)) throw error('ZIP del Excel no válido.');
  const total = buffer.readUInt16LE(p + 10); let offset = buffer.readUInt32LE(p + 16), unpacked = 0;
  if (total > 10000) throw error('El Excel tiene demasiadas entradas.');
  for (let n = 0; n < total; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw error('Índice del Excel no válido.');
    unpacked += buffer.readUInt32LE(offset + 24);
    if (unpacked > 100 * 1024 * 1024) throw error('El Excel descomprimido supera 100 MB.');
    offset += 46 + buffer.readUInt16LE(offset + 28) + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet('Catalogo') || wb.worksheets[0];
  if (!ws || ws.rowCount > 50000) throw error('El Excel debe contener una hoja con menos de 50.000 filas.');
  const rows = []; ws.eachRow({ includeEmpty: true }, (r, i) => { rows[i - 1] = HEADERS.map((_, n) => { const c = r.getCell(n + 1); return c.type === ExcelJS.ValueType.Date ? c.value : text(c.value); }); });
  // In legacy A:K sheets Excel numeric dates may be formatted as plain numbers.
  for (const r of rows.slice(1)) for (const i of [8, 9]) if (/^\d{5}(\.\d+)?$/.test(r[i] || '')) r[i] = date(Number(r[i]));
  return rowsToBooks(rows, norm(rows[0]?.[11]) === 'id web');
}
function xmlSafe(s) {
  return String(s ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function crc32(buf) {
  if (typeof require('node:zlib').crc32 === 'function') return require('node:zlib').crc32(buf) >>> 0;
  let t = crc32.t;
  if (!t) { t = crc32.t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; } }
  let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildZip(entries) {
  const zlib = require('node:zlib');
  const parts = [], central = [];
  let offset = 0;
  for (const [nameStr, content] of entries) {
    const name = Buffer.from(nameStr, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(raw, { level: 4 });
    const crc = crc32(raw);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8); lfh.writeUInt16LE(0, 10); lfh.writeUInt16LE(33, 12);
    lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(name.length, 26); lfh.writeUInt16LE(0, 28);
    parts.push(lfh, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10); cd.writeUInt16LE(0, 12); cd.writeUInt16LE(33, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += lfh.length + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}
async function writeExcel(books) {
  const cols = HEADERS.map((_, i) => String.fromCharCode(65 + i));
  const lastRow = Math.max(2, books.length + 1);
  const maxRow = Math.max(books.length + 100, 500);
  const baseSignaturas = ['Autoayuda', 'Biografía', 'Ensayo', 'No Ficción', 'Novela', 'Otros', 'Poesía', 'Relato', 'Teatro'];
  const allSignaturas = [...new Set([...baseSignaturas, ...books.map(b => text(b.signatura).replace(/[",]/g, ' ').trim()).filter(Boolean)])].sort((a, b) => a.localeCompare(b, 'es'));
  const signaturas = [];
  for (const s of allSignaturas) {
    const next = [...signaturas, s].join(',');
    if (next.length <= 245) signaturas.push(s);
  }
  const estados = ESTADOS.filter(Boolean);
  const cellXml = (ref, val) => '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlSafe(val) + '</t></is></c>';
  const colsXml = HEADERS.map((_, i) => {
    const idx = i + 1;
    const width = (i === 1 || i === 13) ? 50 : i === 0 ? 12 : 22;
    return '<col min="' + idx + '" max="' + idx + '" width="' + width + '" customWidth="1"' + (idx >= 12 ? ' hidden="1"' : '') + '/>';
  }).join('');
  const rowChunks = ['<row r="1">' + HEADERS.map((h, i) => cellXml(cols[i] + '1', h)).join('') + '</row>'];
  for (let i = 0; i < books.length; i++) {
    const rNum = i + 2;
    const vals = bookToRow(books[i]);
    let cells = '';
    for (let c = 0; c < vals.length; c++) {
      if (vals[c] !== '') cells += cellXml(cols[c] + rNum, vals[c]);
    }
    rowChunks.push('<row r="' + rNum + '">' + cells + '</row>');
  }
  const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<dimension ref="A1:S' + lastRow + '"/>' +
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    '<cols>' + colsXml + '</cols>' +
    '<sheetData>' + rowChunks.join('') + '</sheetData>' +
    '<dataValidations count="2">' +
    '<dataValidation type="list" errorStyle="warning" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorTitle="Categoría nueva" error="Valor fuera de la lista sugerida. Puedes aceptarlo igualmente." sqref="E2:E' + maxRow + '"><formula1>&quot;' + xmlSafe(signaturas.join(',')) + '&quot;</formula1></dataValidation>' +
    '<dataValidation type="list" errorStyle="warning" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorTitle="Estado" error="Valor fuera de la lista sugerida. Puedes aceptarlo igualmente." sqref="H2:H' + maxRow + '"><formula1>&quot;' + xmlSafe(estados.join(',')) + '&quot;</formula1></dataValidation>' +
    '</dataValidations>' +
    '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>' +
    '</worksheet>';
  const tableXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Catalogo" displayName="Catalogo" ref="A1:S' + lastRow + '" headerRowCount="1" totalsRowShown="0">' +
    '<autoFilter ref="A1:S' + lastRow + '"/>' +
    '<tableColumns count="' + HEADERS.length + '">' +
    HEADERS.map((h, i) => '<tableColumn id="' + (i + 1) + '" name="' + xmlSafe(h) + '"/>').join('') +
    '</tableColumns>' +
    '<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>' +
    '</table>';
  return buildZip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Catalogo" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>'],
    ['xl/worksheets/sheet1.xml', sheetXml],
    ['xl/worksheets/_rels/sheet1.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>'],
    ['xl/tables/table1.xml', tableXml]
  ]);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw error('No se puede leer ' + path.basename(file) + '. Restaura una copia antes de continuar.', 500); }
}
function atomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
}
function assertUnchanged(actual, before, patch) {
  for (const field of Object.keys(patch)) if (JSON.stringify(actual[field] ?? '') !== JSON.stringify(before[field] ?? '')) throw error('Ese libro cambió en la hoja desde que abriste la ficha. Recarga y revisa los datos antes de guardar.', 409);
}
function decodeXml(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}
async function docxFields(buffer) {
  if (buffer.length > 5 * 1024 * 1024) throw error('El documento supera 5 MB.');
  const zip = await JSZip.loadAsync(buffer); const f = zip.file('word/document.xml'); if (!f) return {};
  if (f._data?.uncompressedSize > 5 * 1024 * 1024) throw error('El texto descomprimido es demasiado grande.');
  const xml = await f.async('string');
  const plain = decodeXml(xml.replace(/<\/w:p>|<w:br\b[^>]*\/>/g, '\n').replace(/<[^>]*>/g, ''));
  const alias = {
    titulo: 'titulo', titutlo: 'titulo', 'titulo segundo': 'titulo',
    autor: 'autor', autora: 'autor', autores: 'autor',
    pagina: 'paginas', paginas: 'paginas', 'pagina s': 'paginas', 'n paginas': 'paginas', 'numero de paginas': 'paginas',
    editorial: 'editorial', editoria: 'editorial', ediorial: 'editorial', editor: 'editorial',
    sinopsis: 'sinopsis', sisnopsis: 'sinopsis', sipnosis: 'sinopsis', sisnopsi: 'sinopsis', resenas: 'sinopsis', resena: 'sinopsis',
    genero: 'genero',
    'fecha de publicacion': 'fechaPublicacion', publicacion: 'fechaPublicacion'
  };
  const out = {}; let current;
  for (const line of plain.split('\n')) {
    const m = line.match(/^\s*([^:]{3,25}):\s*(.*)$/);
    if (m && alias[norm(m[1])]) {
      current = alias[norm(m[1])];
      out[current] = m[2].trim();
    } else if (current && line.trim()) {
      out[current] = (out[current] ? out[current] + ' ' : '') + line.trim();
    }
  }
  return out;
}
function titleFromFileBase(base) {
  let t = String(base ?? '').trim();
  if (!t) return '';
  const m = t.match(/^(.*?),\s*(el|la|los|las|un|una|unos|unas)\s*$/i);
  if (m && m[1].trim()) {
    const art = m[2].toLowerCase();
    t = art[0].toUpperCase() + art.slice(1) + ' ' + m[1].trim();
  }
  return t.replace(/^([¡¿"«'(\s]*)([a-záéíóúñü])/, (_, pre, ch) => pre + ch.toUpperCase());
}
function escapeXml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function buildDocx(book) {
  const lines = [];
  const add = (label, value) => {
    const v = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (v) lines.push(label + ': ' + v);
  };
  add('TITULO', book.titulo);
  add('AUTOR', book.autor);
  add('PAGINAS', book.paginas);
  add('EDITORIAL', book.editorial);
  add('SINOPSIS', book.sinopsis);
  const body = lines.map(l => '<w:p><w:r><w:t xml:space="preserve">' + escapeXml(l) + '</w:t></w:r></w:p>').join('');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '</w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
function docBaseName(book) {
  const cleanFile = s => String(s ?? '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const portada = (book.portadas || [])[0] || '';
  if (portada && !(book.id && portada.startsWith(book.id + '-'))) {
    const base = portada.replace(/\.[a-z0-9]+$/i, '').replace(/\s+0?[123][a-z]?$/i, '').trim();
    if (base) return cleanFile(base);
  }
  const [articulo, resto] = splitTitle(book.titulo);
  const t = cleanFile(resto.toLowerCase());
  if (!t) return cleanFile(book.id || 'libro');
  return articulo ? cleanFile(t + ', ' + articulo.toLowerCase()) : t;
}
const ROMAN_MAP = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
function extractVolume(s) {
  const t = norm(s);
  if (!t) return '';
  const mVol = t.match(/\b(?:vol(?:umen)?|tomo|parte|libro|n|num)\s+(i|ii|iii|iv|v|vi|vii|viii|ix|x|\d{1,2})\b/);
  if (mVol) return String(ROMAN_MAP[mVol[1]] || Number(mVol[1]));
  const mEnd = t.match(/\s(i|ii|iii|iv|v|vi|vii|viii|ix|x|\d{1,2})$/);
  if (mEnd) return String(ROMAN_MAP[mEnd[1]] || Number(mEnd[1]));
  return '';
}
function sameVolume(a, b) {
  return extractVolume(a) === extractVolume(b);
}
function parseMediaFile(fileName) {
  if (!safeName(fileName) || fileName.startsWith('~$')) return null;
  const extMatch = fileName.match(/\.(jpg|jpeg|png|webp|docx|pdf|txt|md)$/i);
  if (!extMatch) return null;
  const ext = '.' + extMatch[1].toLowerCase();
  const isImg = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
  const isDoc = ['.docx', '.pdf', '.txt', '.md'].includes(ext);
  let stem = fileName.slice(0, -ext.length).trim();
  let tomo = '';
  let copyTag = '';
  const mTomo = stem.match(/^(.*?)\s*[\(\[\{]\s*([IVX]{1,4})\s*[\)\]\}]\s*$/);
  if (mTomo && mTomo[1].trim()) {
    tomo = mTomo[2].toUpperCase();
    stem = mTomo[1].trim();
  } else {
    const mCopy = stem.match(/^(.*?)\s*[\(\[\{]\s*(\d{1,2})\s*[\)\]\}]\s*$/);
    if (mCopy && mCopy[1].trim()) {
      copyTag = '(' + mCopy[2] + ')';
      stem = mCopy[1].trim();
    }
  }
  const m = stem.match(/^(.*?)[\s_-]+0?([123])(?:\s*([a-z])|-([2-9]))?$/i);
  if (!m) return null;
  let baseName = m[1].trim();
  if (!baseName) return null;
  const slot = m[2];
  const variant = (m[3] ? m[3].toLowerCase() : '') || (m[4] ? '-' + m[4] : '') || copyTag;
  if (tomo) {
    const mi = baseName.match(/^(.*?),\s*(el|la|los|las|un|una|unos|unas)\s*$/i);
    if (mi) baseName = mi[2] + ' ' + mi[1].trim();
    baseName = baseName + ' ' + tomo;
  }
  const key = keyTitle(baseName);
  if (!key) return null;
  return { baseName, key, slot, variant, ext, isImg, isDoc, tomo };
}
function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = b.charCodeAt(j - 1) === ca ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[lb];
}
function titleSimilarity(a, b) {
  if (a === b) return 1;
  const max = Math.max(a.length, b.length);
  if (!max) return 1;
  if (Math.abs(a.length - b.length) > Math.max(2, Math.floor(max * 0.16))) return 0;
  return 1 - levenshtein(a, b) / max;
}
module.exports = { HEADERS, FIELDS, SHEET_FIELDS, EXTRA_FIELDS, ESTADOS, norm, keyTitle, error, safeName, cleanBook, detectSchema, rowsToBooks, splitTitle, bookToRow, revision, readExcel, writeExcel, readJson, atomic, assertUnchanged, docxFields, buildDocx, docBaseName, titleFromFileBase, extractVolume, sameVolume, parseMediaFile, titleSimilarity };
