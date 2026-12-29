'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { PublicClientApplication } = require('@azure/msal-node');
const { OAuth2Client } = require('google-auth-library');
const ExcelJS = require('exceljs');
const { HEADERS, FIELDS, SHEET_FIELDS, EXTRA_FIELDS, detectSchema, norm, cleanBook, rowsToBooks, bookToRow, assertUnchanged, atomic, readJson, error } = require('./modelo.cjs');
const GRAPH = 'https://graph.microsoft.com/v1.0';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MS_SCOPES = ['https://graph.microsoft.com/Files.ReadWrite', 'offline_access'];
const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive'];
const enc = encodeURIComponent;
function assignMissingIds(rows) {
  const missing = [];
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i]?.[1] ?? '').trim() && !String(rows[i][11] ?? '').trim()) {
      rows[i][11] = crypto.randomUUID(); missing.push({ row: i + 1, id: rows[i][11] });
    }
  }
  rowsToBooks(rows); // Validate the complete schema and duplicate IDs before writing.
  return missing;
}
function required(env, names) { for (const n of names) if (!env[n]) throw error('Falta configurar ' + n + '. Consulta la guía de esta alternativa.', 503); }
async function request(url, { token, method = 'GET', body, headers = {}, raw = false, fetcher = fetch } = {}) {
  const res = await fetcher(url, { method, headers: { Authorization: 'Bearer ' + token, ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)), signal: AbortSignal.timeout(45000) });
  if (!res.ok) {
    let detail = ''; try { const j = await res.json(); detail = j.error?.message || ''; } catch { }
    if (res.status === 400 && /must not be an Office file|operation is not supported for this document/i.test(detail)) {
      throw error('Ese enlace apunta a un archivo Excel (.xlsx) en Drive, no a una hoja nativa de Google Sheets. Ábrelo en Drive, pulsa «Archivo → Guardar como hoja de cálculo de Google» y pega el enlace de la copia nueva.', 400);
    }
    throw error(res.status === 401 ? 'La conexión ha caducado. Vuelve a conectar la cuenta.' : res.status === 429 ? 'El proveedor pide esperar. Inténtalo dentro de un minuto.' : 'El proveedor rechazó la operación (' + res.status + '). ' + detail.slice(0, 350), res.status === 409 || res.status === 412 ? 409 : 503);
  }
  if (raw) return Buffer.from(await res.arrayBuffer());
  return res.status === 204 ? {} : res.json();
}
function microsoftClient(env, dataDir) {
  required(env, ['MS_CLIENT_ID', 'MS_TENANT_ID']);
  const cacheFile = path.join(dataDir, 'msal-cache.json');
  return new PublicClientApplication({ auth: { clientId: env.MS_CLIENT_ID, authority: 'https://login.microsoftonline.com/' + enc(env.MS_TENANT_ID) }, cache: { cachePlugin: {
    beforeCacheAccess: async context => { if (fs.existsSync(cacheFile)) context.tokenCache.deserialize(fs.readFileSync(cacheFile, 'utf8')); },
    afterCacheAccess: async context => { if (context.cacheHasChanged) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(cacheFile + '.tmp', context.tokenCache.serialize(), { mode: 0o600 }); fs.renameSync(cacheFile + '.tmp', cacheFile); } }
  } } });
}
function googleClient(env, dataDir, redirect) {
  required(env, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
  const client = new OAuth2Client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, redirect);
  const tokenFile = path.join(dataDir, 'google-token.json');
  const credentials = readJson(tokenFile, {});
  if (env.GOOGLE_REFRESH_TOKEN) credentials.refresh_token = env.GOOGLE_REFRESH_TOKEN;
  client.setCredentials(credentials);
  client.on('tokens', tokens => atomic(tokenFile, { ...readJson(tokenFile, {}), ...tokens }));
  return client;
}
class Microsoft {
  constructor(env, dataDir, deps = {}) {
    required(env, ['MS_DRIVE_ID', 'MS_EXCEL_ID', 'MS_FOLDER_ID']);
    this.env = env; this.name = 'Microsoft 365 (OneDrive / SharePoint)'; this.fetcher = deps.fetcher || fetch;
    this.client = deps.client || microsoftClient(env, dataDir);
    this.root = GRAPH + '/drives/' + enc(env.MS_DRIVE_ID);
    this.workbook = this.root + '/items/' + enc(env.MS_EXCEL_ID) + '/workbook';
  }
  async token() {
    const accounts = await this.client.getTokenCache().getAllAccounts();
    if (accounts.length !== 1) throw error('Conecta una cuenta Microsoft del centro con npm run conectar:microsoft.', 503);
    try { return (await this.client.acquireTokenSilent({ account: accounts[0], scopes: MS_SCOPES })).accessToken; }
    catch { throw error('Microsoft necesita que vuelvas a iniciar sesión: npm run conectar:microsoft.', 503); }
  }
  async call(url, options) {
    if (!url.startsWith(GRAPH + '/')) throw error('Enlace inesperado del proveedor.', 502);
    return request(url, { ...options, token: await this.token(), fetcher: this.fetcher });
  }
  async rows() {
    const data = await this.call(this.workbook + '/tables/Catalogo/range');
    const rows = data.values || [];
    const address = data.address || '';
    if (!/!\$?A\$?1:/.test(address)) throw error('La tabla Catalogo debe comenzar en A1 y usar las columnas A:S.', 503);
    const missing = assignMissingIds(rows);
    if (missing.length) {
      const ids = rows.slice(1).map((row, i) => [missing.some(item => item.row === i + 2) ? row[11] : null]);
      await this.call(this.workbook + '/worksheets/' + enc(this.env.MS_SHEET_NAME || 'Catalogo') + "/range(address='L2:L" + rows.length + "')", { method: 'PATCH', body: { values: ids } });
    }
    return rows;
  }
  async listBooks() { return rowsToBooks(await this.rows()); }
  async patch(id, patch, before) {
    const rows = await this.rows(), books = rowsToBooks(rows);
    const current = books.find(x => x.id === id);
    if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
    assertUnchanged(current, before, patch);
    // null leaves each untouched cell unchanged in the Excel API.
    const values = FIELDS.map(f => Object.hasOwn(patch, f) ? bookToRow({ ...current, ...patch })[FIELDS.indexOf(f)] : null);
    // Split a leading article into the existing A/B convention when changing a title.
    if (Object.hasOwn(patch, 'titulo')) values[0] = bookToRow({ ...current, ...patch })[0];
    for (let i = 0; i < values.length; i++) if (typeof values[i] === 'string' && /^[=+@]/.test(values[i])) values[i] = "'" + values[i];
    const escaped = this.env.MS_SHEET_NAME || 'Catalogo';
    await this.call(this.workbook + '/worksheets/' + enc(escaped) + "/range(address='A" + current.fila + ':S' + current.fila + "')", { method: 'PATCH', body: { values: [values] } });
    return { ...current, ...patch };
  }
  async add(book) {
    const rows = await this.rows();
    if (rowsToBooks(rows).some(b => b.id === book.id)) return book; // Idempotent retry after a lost response.
    await this.call(this.workbook + '/tables/Catalogo/rows/add', { method: 'POST', body: { index: null, values: [bookToRow(book).map(v => /^[=+@]/.test(v) ? "'" + v : v)] } });
    return book;
  }
  async remove(id, before) {
    const current = rowsToBooks(await this.rows()).find(x => x.id === id);
    if (!current) throw error('El libro ya no está en el Excel. Actualiza el catálogo.', 409);
    assertUnchanged(current, before, cleanBook(before));
    const addr = 'A' + current.fila + ':S' + current.fila;
    const sheetName = this.env.MS_SHEET_NAME || 'Catalogo';
    await this.call(this.workbook + "/worksheets/" + enc(sheetName) + "/range(address='" + addr + "')/delete", { method: 'POST', body: { shift: 'Up' } });
    return { eliminado: id };
  }
  async listMedia() {
    let url = this.root + '/items/' + enc(this.env.MS_FOLDER_ID) + '/children?$select=id,name,size,lastModifiedDateTime,eTag,file&$top=200'; const all = [];
    while (url) { const page = await this.call(url); all.push(...(page.value || []).filter(f => f.file)); url = page['@odata.nextLink']; }
    return all.map(f => ({ id: f.id, name: f.name, size: f.size, tag: f.eTag || f.lastModifiedDateTime }));
  }
  async download(file) { return this.call(this.root + '/items/' + enc(file.id) + '/content', { raw: true }); }
  async upload(name, buffer, mime) {
    const file = await this.call(this.root + '/items/' + enc(this.env.MS_FOLDER_ID) + ':/' + enc(name) + ':/content', { method: 'PUT', body: buffer, headers: { 'Content-Type': mime } });
    return { id: file.id, name: file.name, size: file.size, tag: file.eTag };
  }
  async update(file, buffer, mime) {
    const updated = await this.call(this.root + '/items/' + enc(file.id) + '/content', { method: 'PUT', body: buffer, headers: { 'Content-Type': mime } });
    return { id: updated.id, name: updated.name || file.name, size: updated.size ?? buffer.length, tag: updated.eTag || String(Date.now()) };
  }
  async trash(file) {
    if (!file?.id) return;
    await this.call(this.root + '/items/' + enc(file.id), { method: 'DELETE' });
  }
}
class Google {
  constructor(env, dataDir, deps = {}) {
    required(env, ['GOOGLE_SHEET_ID', 'GOOGLE_FOLDER_ID']); this.env = env; this.name = 'Google Sheets + Drive';
    this.client = deps.client || googleClient(env, dataDir); this.fetcher = deps.fetcher || fetch;
    this.sheet = env.GOOGLE_SHEET_NAME || 'Catalogo'; this.root = SHEETS + '/' + enc(env.GOOGLE_SHEET_ID);
    this.sheetGridId = null;
    this.simpleSheet = undefined;
    this.excelInDrive = false;
    this._excelTag = '';
    this._excelRows = null;
  }
  async token() { try { const r = await this.client.getAccessToken(); if (!r.token) throw new Error(); return r.token; } catch { throw error('Conecta Google con npm run conectar:google o renueva el acceso.', 503); } }
  async call(url, options) {
    if (!['https://sheets.googleapis.com/', 'https://www.googleapis.com/'].some(prefix => url.startsWith(prefix))) throw error('Enlace inesperado del proveedor.', 502);
    return request(url, { ...options, token: await this.token(), fetcher: this.fetcher });
  }
  range(range) { return "'" + this.sheet.replace(/'/g, "''") + "'!" + range; }
  async resolveSheet() {
    const meta = await this.call(this.root + '?fields=sheets.properties.title');
    const titles = (meta.sheets || []).map(s => s.properties?.title).filter(Boolean);
    if (!titles.length) throw error('La hoja de Google Sheets no tiene ninguna pestaña.', 400);
    const wanted = norm(this.sheet);
    const chosen = titles.find(t => norm(t) === wanted) ||
      titles.find(t => ['biblioteca', 'catalogo'].includes(norm(t))) ||
      titles[0];
    this.sheet = chosen;
    this.sheetGridId = null;
    return chosen;
  }
  async resolveSheetId() {
    if (this.sheetGridId != null) return this.sheetGridId;
    const meta = await this.call(this.root + '?fields=sheets.properties(sheetId,title)');
    const sheets = (meta.sheets || []).map(s => s.properties).filter(p => p && p.title);
    const wanted = norm(this.sheet);
    const match = sheets.find(p => norm(p.title) === wanted) || sheets[0];
    if (!match || match.sheetId == null) throw error('No se ha podido localizar la pestaña en Google Sheets.', 400);
    this.sheet = match.title;
    this.sheetGridId = match.sheetId;
    return this.sheetGridId;
  }
  extractCell(v) {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (v && typeof v === 'object') return this.extractCell(v.result ?? v.text ?? (v.richText || []).map(x => x.text).join(''));
    return v == null ? '' : String(v);
  }
  async loadExcelWorkbook() {
    const buf = await this.call(DRIVE + '/files/' + enc(this.env.GOOGLE_SHEET_ID) + '?alt=media', { raw: true });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const wanted = norm(this.sheet);
    const ws = wb.worksheets.find(w => norm(w.name) === wanted) ||
      wb.worksheets.find(w => ['biblioteca', 'catalogo'].includes(norm(w.name))) ||
      wb.worksheets[0];
    if (!ws) throw error('El archivo Excel en Drive no tiene ninguna hoja.', 400);
    this.sheet = ws.name;
    const rows = [];
    ws.eachRow({ includeEmpty: true }, (r, i) => {
      rows[i - 1] = HEADERS.map((_, n) => this.extractCell(r.getCell(n + 1).value));
    });
    const schema = detectSchema(rows[0]);
    if (schema === 'excel') this.simpleSheet = true;
    else if (schema === 'full') this.simpleSheet = false;
    else rowsToBooks(rows, 'auto');
    return { wb, ws, rows };
  }
  async saveExcelWorkbook(wb) {
    const outBuf = Buffer.from(await wb.xlsx.writeBuffer());
    const updated = await this.call('https://www.googleapis.com/upload/drive/v3/files/' + enc(this.env.GOOGLE_SHEET_ID) + '?uploadType=media&fields=id,md5Checksum,modifiedTime', {
      method: 'PATCH',
      body: outBuf,
      headers: { 'Content-Type': XLSX_MIME }
    });
    this._excelTag = updated.md5Checksum || updated.modifiedTime || '';
    this._excelRows = null;
  }
  async readExcelInDrive() {
    let tag = '';
    try {
      const meta = await this.call(DRIVE + '/files/' + enc(this.env.GOOGLE_SHEET_ID) + '?fields=id,md5Checksum,modifiedTime');
      tag = meta.md5Checksum || meta.modifiedTime || '';
      if (tag && tag === this._excelTag && this._excelRows) return this._excelRows;
    } catch { /* fall through to direct download */ }
    const { wb, ws, rows } = await this.loadExcelWorkbook();
    if (!this.simpleSheet) {
      const missing = assignMissingIds(rows);
      if (missing.length) {
        for (const item of missing) {
          const r = ws.getRow(item.row);
          r.getCell(12).value = item.id;
          r.commit();
        }
        await this.saveExcelWorkbook(wb);
      }
    } else {
      rowsToBooks(rows, 'auto');
    }
    this._excelTag = tag;
    this._excelRows = rows;
    return rows;
  }
  async rows() {
    if (this.excelInDrive) return this.readExcelInDrive();
    let r;
    try {
      r = await this.call(this.root + '/values/' + enc(this.range('A:S')) + '?valueRenderOption=FORMATTED_VALUE');
    } catch (e) {
      if (/must not be an Office file|operation is not supported for this document|Guardar como hoja de cálculo de Google/i.test(e.message || '')) {
        this.excelInDrive = true;
        return this.readExcelInDrive();
      }
      if (!/Unable to parse range/i.test(e.message || '')) throw e;
      await this.resolveSheet();
      r = await this.call(this.root + '/values/' + enc(this.range('A:S')) + '?valueRenderOption=FORMATTED_VALUE');
    }
    const rows = r.values || [];
    const schema = detectSchema(rows[0]);
    if (schema === 'excel') {
      this.simpleSheet = true;
      rowsToBooks(rows, 'auto');
      return rows;
    }
    if (schema === 'full') {
      this.simpleSheet = false;
      const missing = assignMissingIds(rows);
      if (missing.length) await this.call(this.root + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data: missing.map(item => ({ range: this.range('L' + item.row), values: [[item.id]] })) } });
      return rows;
    }
    rowsToBooks(rows, 'auto');
    return rows;
  }
  async listBooks() { return rowsToBooks(await this.rows(), 'auto'); }
  async patch(id, patch, before) {
    if (this.simpleSheet === undefined) await this.rows();
    if (this.excelInDrive) {
      const sheetPatch = {};
      for (const k of Object.keys(patch)) if (!this.simpleSheet || SHEET_FIELDS.includes(k)) sheetPatch[k] = patch[k];
      if (this.simpleSheet && !Object.keys(sheetPatch).length) return { ...before, ...patch };
      const { wb, ws, rows } = await this.loadExcelWorkbook();
      const current = rowsToBooks(rows, 'auto').find(x => x.id === id);
      if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
      assertUnchanged(current, before, sheetPatch);
      const merged = { ...current };
      if (this.simpleSheet) for (const k of EXTRA_FIELDS) merged[k] = before[k];
      Object.assign(merged, patch);
      const values = bookToRow(merged);
      const limit = this.simpleSheet ? 11 : FIELDS.length;
      const columns = Object.keys(sheetPatch).map(f => FIELDS.indexOf(f)).filter(i => i >= 0 && i < limit);
      if (Object.hasOwn(sheetPatch, 'titulo')) columns.push(0);
      const row = ws.getRow(current.fila);
      for (const i of [...new Set(columns)]) row.getCell(i + 1).value = values[i];
      row.commit();
      await this.saveExcelWorkbook(wb);
      return merged;
    }
    if (this.simpleSheet) {
      const sheetPatch = {};
      for (const k of Object.keys(patch)) if (SHEET_FIELDS.includes(k)) sheetPatch[k] = patch[k];
      if (!Object.keys(sheetPatch).length) return { ...before, ...patch };
      const current = rowsToBooks(await this.rows(), 'auto').find(x => x.id === id);
      if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
      assertUnchanged(current, before, sheetPatch);
      const merged = { ...current };
      for (const k of EXTRA_FIELDS) merged[k] = before[k];
      Object.assign(merged, patch);
      const values = bookToRow(merged);
      const columns = Object.keys(sheetPatch).map(f => FIELDS.indexOf(f)).filter(i => i >= 0 && i < 11);
      if (Object.hasOwn(sheetPatch, 'titulo')) columns.push(0);
      const data = [...new Set(columns)].map(i => ({ range: this.range(String.fromCharCode(65 + i) + current.fila), values: [[values[i]]] }));
      if (data.length) await this.call(this.root + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data } });
      return merged;
    }
    const current = rowsToBooks(await this.rows(), 'auto').find(x => x.id === id);
    if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
    assertUnchanged(current, before, patch);
    const values = bookToRow({ ...current, ...patch });
    const columns = Object.keys(patch).map(f => FIELDS.indexOf(f)).filter(i => i >= 0);
    if (Object.hasOwn(patch, 'titulo')) columns.push(0);
    const data = [...new Set(columns)].map(i => ({ range: this.range(String.fromCharCode(65 + i) + current.fila), values: [[values[i]]] }));
    await this.call(this.root + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data } });
    return { ...current, ...patch };
  }
  async add(book) {
    if (this.simpleSheet === undefined) await this.rows();
    if (this.excelInDrive) {
      const { wb, ws, rows } = await this.loadExcelWorkbook();
      if (!this.simpleSheet && rowsToBooks(rows, 'auto').some(b => b.id === book.id)) return book;
      let lastDataRow = 1;
      for (let i = 1; i < rows.length; i++) {
        if (Array.isArray(rows[i]) && rows[i].some(v => String(v ?? '').trim() !== '')) lastDataRow = i + 1;
      }
      const nextRowNum = lastDataRow + 1;
      const vals = this.simpleSheet ? bookToRow(book).slice(0, 11) : bookToRow(book);
      const row = ws.getRow(nextRowNum);
      vals.forEach((v, idx) => { row.getCell(idx + 1).value = v; });
      row.commit();
      await this.saveExcelWorkbook(wb);
      book.fila = nextRowNum;
      if (this.simpleSheet) book.id = 'r' + nextRowNum;
      return book;
    }
    if (this.simpleSheet) {
      const res = await this.call(this.root + '/values/' + enc(this.range('A:K')) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values: [bookToRow(book).slice(0, 11)] } });
      const m = /!\$?[A-Z]+\$?(\d+)(?::|$)/.exec(res?.updates?.updatedRange || '');
      if (m) {
        book.fila = Number(m[1]);
        book.id = 'r' + book.fila;
      } else {
        const rows = await this.rows();
        book.fila = rows.length;
        book.id = 'r' + book.fila;
      }
      return book;
    }
    if ((await this.listBooks()).some(b => b.id === book.id)) return book;
    await this.call(this.root + '/values/' + enc(this.range('A:S')) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values: [bookToRow(book)] } });
    return book;
  }
  async addMany(books) {
    if (!books || !books.length) return [];
    if (books.length === 1) return [await this.add(books[0])];
    if (this.simpleSheet === undefined) await this.rows();
    if (this.excelInDrive) {
      const { wb, ws, rows } = await this.loadExcelWorkbook();
      const existingIds = this.simpleSheet ? null : new Set(rowsToBooks(rows, 'auto').map(b => b.id));
      let lastDataRow = 1;
      for (let i = 1; i < rows.length; i++) {
        if (Array.isArray(rows[i]) && rows[i].some(v => String(v ?? '').trim() !== '')) lastDataRow = i + 1;
      }
      const added = [];
      for (const book of books) {
        if (existingIds && existingIds.has(book.id)) continue;
        lastDataRow++;
        const vals = this.simpleSheet ? bookToRow(book).slice(0, 11) : bookToRow(book);
        const row = ws.getRow(lastDataRow);
        vals.forEach((v, idx) => { row.getCell(idx + 1).value = v; });
        row.commit();
        book.fila = lastDataRow;
        if (this.simpleSheet) book.id = 'r' + lastDataRow;
        if (existingIds) existingIds.add(book.id);
        added.push(book);
      }
      if (added.length) await this.saveExcelWorkbook(wb);
      return added;
    }
    if (this.simpleSheet) {
      const values = books.map(b => bookToRow(b).slice(0, 11));
      const res = await this.call(this.root + '/values/' + enc(this.range('A:K')) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values } });
      const m = /!\$?[A-Z]+\$?(\d+)(?::|$)/.exec(res?.updates?.updatedRange || '');
      let startRow = m ? Number(m[1]) : 0;
      if (!startRow) {
        const rows = await this.rows();
        startRow = Math.max(2, rows.length - books.length + 1);
      }
      books.forEach((b, idx) => {
        b.fila = startRow + idx;
        b.id = 'r' + b.fila;
      });
      return books;
    }
    const existing = new Set((await this.listBooks()).map(b => b.id));
    const fresh = books.filter(b => !existing.has(b.id));
    if (!fresh.length) return [];
    await this.call(this.root + '/values/' + enc(this.range('A:S')) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: { values: fresh.map(b => bookToRow(b)) } });
    return fresh;
  }
  async remove(id, before) {
    if (this.simpleSheet === undefined) await this.rows();
    const checkFields = {};
    const keys = this.simpleSheet ? SHEET_FIELDS.filter(f => f !== 'articulo') : Object.keys(cleanBook(before));
    for (const k of keys) checkFields[k] = before[k];
    if (this.excelInDrive) {
      const { wb, ws, rows } = await this.loadExcelWorkbook();
      const current = rowsToBooks(rows, 'auto').find(x => x.id === id);
      if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
      assertUnchanged(current, before, checkFields);
      ws.spliceRows(current.fila, 1);
      await this.saveExcelWorkbook(wb);
      return { eliminado: id };
    }
    const current = rowsToBooks(await this.rows(), 'auto').find(x => x.id === id);
    if (!current) throw error('El libro ya no está en la hoja. Actualiza el catálogo.', 409);
    assertUnchanged(current, before, checkFields);
    const sheetId = await this.resolveSheetId();
    await this.call(this.root + ':batchUpdate', {
      method: 'POST',
      body: {
        requests: [{
          deleteDimension: {
            range: { sheetId, dimension: 'ROWS', startIndex: current.fila - 1, endIndex: current.fila }
          }
        }]
      }
    });
    return { eliminado: id };
  }
  async listMedia() {
    const all = []; let pageToken = '';
    do {
      const q = "'" + this.env.GOOGLE_FOLDER_ID.replace(/'/g, "\\'") + "' in parents and trashed = false";
      const qs = new URLSearchParams({ q, fields: 'nextPageToken,files(id,name,size,modifiedTime,md5Checksum,mimeType)', pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
      const page = await this.call(DRIVE + '/files?' + qs); all.push(...(page.files || []).filter(f => !f.mimeType.startsWith('application/vnd.google-apps.'))); pageToken = page.nextPageToken;
    } while (pageToken);
    return all.map(f => ({ id: f.id, name: f.name, size: Number(f.size || 0), tag: f.md5Checksum || f.modifiedTime }));
  }
  async download(file) { return this.call(DRIVE + '/files/' + enc(file.id) + '?alt=media', { raw: true }); }
  async upload(name, buffer, mime) {
    // OAuth of a real Google user also works with personal Drive storage quotas.
    const meta = await this.call(DRIVE + '/files?fields=id,name,size,modifiedTime', { method: 'POST', body: { name, parents: [this.env.GOOGLE_FOLDER_ID] } });
    const uploaded = await this.call('https://www.googleapis.com/upload/drive/v3/files/' + enc(meta.id) + '?uploadType=media&fields=id,name,size,md5Checksum,modifiedTime', { method: 'PATCH', body: buffer, headers: { 'Content-Type': mime } });
    return { id: uploaded.id, name: uploaded.name, size: Number(uploaded.size), tag: uploaded.md5Checksum || uploaded.modifiedTime };
  }
  async update(file, buffer, mime) {
    const uploaded = await this.call('https://www.googleapis.com/upload/drive/v3/files/' + enc(file.id) + '?uploadType=media&fields=id,name,size,md5Checksum,modifiedTime', { method: 'PATCH', body: buffer, headers: { 'Content-Type': mime } });
    return { id: uploaded.id, name: uploaded.name || file.name, size: Number(uploaded.size || buffer.length), tag: uploaded.md5Checksum || uploaded.modifiedTime || String(Date.now()) };
  }
  async trashFolderId(createIfMissing = false) {
    if (this._trashFolderId) return this._trashFolderId;
    const q = "'" + this.env.GOOGLE_FOLDER_ID.replace(/'/g, "\\'") + "' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = '_papelera'";
    const page = await this.call(DRIVE + '/files?' + new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' }));
    const hit = (page.files || [])[0];
    if (hit) { this._trashFolderId = hit.id; return hit.id; }
    if (!createIfMissing) return null;
    const created = await this.call(DRIVE + '/files?fields=id', {
      method: 'POST',
      body: { name: '_papelera', mimeType: 'application/vnd.google-apps.folder', parents: [this.env.GOOGLE_FOLDER_ID] }
    });
    this._trashFolderId = created.id;
    return created.id;
  }
  async trash(file) {
    if (!file?.id) return;
    try {
      await this.call(DRIVE + '/files/' + enc(file.id) + '?fields=id,trashed', { method: 'PATCH', body: { trashed: true } });
    } catch {
      // In shared folders owned by another Google account, Editors cannot trash owner files,
      // so fall back to moving the file into a sibling/child "_papelera" folder.
      const trashId = await this.trashFolderId(true);
      const qs = new URLSearchParams({ addParents: trashId, removeParents: this.env.GOOGLE_FOLDER_ID, fields: 'id,parents' });
      await this.call(DRIVE + '/files/' + enc(file.id) + '?' + qs, { method: 'PATCH', body: {} });
    }
  }
  async restore(name) {
    const safeEsc = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = "'" + this.env.GOOGLE_FOLDER_ID.replace(/'/g, "\\'") + "' in parents and trashed = true and name = '" + safeEsc + "'";
    const qs = new URLSearchParams({ q, fields: 'files(id,name,size,modifiedTime,md5Checksum)', pageSize: '5', orderBy: 'modifiedTime desc' });
    const page = await this.call(DRIVE + '/files?' + qs);
    const hit = (page.files || [])[0];
    if (hit) {
      const restored = await this.call(DRIVE + '/files/' + enc(hit.id) + '?fields=id,name,size,md5Checksum,modifiedTime', { method: 'PATCH', body: { trashed: false } });
      return { id: restored.id, name: restored.name, size: Number(restored.size || 0), tag: restored.md5Checksum || restored.modifiedTime };
    }
    const trashId = await this.trashFolderId(false);
    if (!trashId) return null;
    const q2 = "'" + trashId.replace(/'/g, "\\'") + "' in parents and trashed = false and name = '" + safeEsc + "'";
    const page2 = await this.call(DRIVE + '/files?' + new URLSearchParams({ q: q2, fields: 'files(id,name,size,modifiedTime,md5Checksum)', pageSize: '5', orderBy: 'modifiedTime desc' }));
    const hit2 = (page2.files || [])[0];
    if (!hit2) return null;
    const moveQs = new URLSearchParams({ addParents: this.env.GOOGLE_FOLDER_ID, removeParents: trashId, fields: 'id,name,size,md5Checksum,modifiedTime' });
    const moved = await this.call(DRIVE + '/files/' + enc(hit2.id) + '?' + moveQs, { method: 'PATCH', body: {} });
    return { id: moved.id, name: moved.name, size: Number(moved.size || 0), tag: moved.md5Checksum || moved.modifiedTime };
  }
}
class Independiente {
  constructor(dataDir) { this.dataDir = dataDir; this.name = 'Nube independiente'; this.mediaDir = path.join(dataDir, 'media'); this.trashDir = path.join(this.mediaDir, '.papelera'); fs.mkdirSync(this.mediaDir, { recursive: true }); }
  async listMedia() { return fs.readdirSync(this.mediaDir).filter(n => !n.startsWith('.')).map(name => { const s = fs.statSync(path.join(this.mediaDir, name)); return { id: name, name, size: s.size, tag: String(s.mtimeMs) }; }); }
  async download(file) { return fs.readFileSync(path.join(this.mediaDir, file.name)); }
  async upload(name, buffer) { fs.writeFileSync(path.join(this.mediaDir, name), buffer); return { id: name, name, size: buffer.length, tag: String(Date.now()) }; }
  async update(file, buffer) { const name = file.name; fs.writeFileSync(path.join(this.mediaDir, name), buffer); return { id: name, name, size: buffer.length, tag: String(Date.now()) }; }
  async trash(file) {
    const src = path.join(this.mediaDir, file.name);
    if (!fs.existsSync(src)) return;
    fs.mkdirSync(this.trashDir, { recursive: true });
    fs.renameSync(src, path.join(this.trashDir, file.name));
  }
  async restore(name) {
    const src = path.join(this.trashDir, name);
    if (!fs.existsSync(src)) return null;
    const dst = path.join(this.mediaDir, name);
    fs.renameSync(src, dst);
    const s = fs.statSync(dst);
    return { id: name, name, size: s.size, tag: String(s.mtimeMs) };
  }
}
function createProvider(env, dataDir) {
  switch (env.CLOUD_PROVIDER || 'independiente') {
    case 'independiente': return new Independiente(dataDir);
    case 'microsoft': return new Microsoft(env, dataDir);
    case 'google': return new Google(env, dataDir);
    default: throw error('CLOUD_PROVIDER debe ser independiente, microsoft o google.');
  }
}
module.exports = { createProvider, Microsoft, Google, Independiente, microsoftClient, googleClient, MS_SCOPES, GOOGLE_SCOPES };
