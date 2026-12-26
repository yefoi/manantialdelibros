'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { error, cleanBook, revision, readJson, atomic, assertUnchanged, readExcel, safeName, keyTitle, docxFields } = require('./modelo.cjs');
class Catalogo {
  constructor(provider, dataDir, source, options = {}) {
    this.provider = provider; this.dataDir = dataDir; this.file = path.join(dataDir, 'catalogo-nube.json');
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.state = readJson(this.file, { source, libros: [], historial: [], generado: new Date().toISOString() });
    if (this.state.source !== source) throw error('Esta carpeta de datos pertenece a otra alternativa o catálogo. Usa un volumen distinto para cada configuración.', 500);
    this.queue = Promise.resolve(); this.files = []; this.lastError = ''; this.lastSync = ''; this.busy = false;
  }
  serial(work) { const result = this.queue.then(work); this.queue = result.catch(() => {}); return result; }
  save() { this.state.generado = new Date().toISOString(); atomic(this.file, this.state); if (this.onChange) try { this.onChange(this.state.generado); } catch {} }
  publicBooks() { return this.state.libros.map(b => ({ ...b, _revision: revision(b) })); }
  history(action, before, after, usuario = '') {
    this.state.historial.unshift({ id: crypto.randomUUID(), fecha: new Date().toISOString(), accion: action, usuario: String(usuario || ''), titulo: (after || before)?.titulo, libroId: (after || before)?.id, antes: before, despues: after });
    this.state.historial = this.state.historial.slice(0, 400);
  }
  async refresh() {
    this.busy = true;
    try {
      // Validate all external data before replacing the last working snapshot.
      const prevBooks = this.state.libros;
      const books = this.provider.listBooks ? await this.provider.listBooks() : this.state.libros;
      const files = await this.provider.listMedia();
      const changed = JSON.stringify(this.state.libros) !== JSON.stringify(books) || JSON.stringify(this.files) !== JSON.stringify(files);
      if (this.provider.listBooks && prevBooks.length && JSON.stringify(prevBooks) !== JSON.stringify(books)) {
        const prevIds = new Set(prevBooks.map(b => b.id));
        const nextIds = new Set(books.map(b => b.id));
        const altas = books.filter(b => !prevIds.has(b.id)).map(b => ({ id: b.id, titulo: b.titulo, autor: b.autor, editorial: b.editorial, signatura: b.signatura, estanteria: b.estanteria, balda: b.balda, estado: b.estado }));
        const bajas = prevBooks.filter(b => !nextIds.has(b.id)).map(b => ({ titulo: b.titulo, autor: b.autor, editorial: b.editorial, signatura: b.signatura, estanteria: b.estanteria, balda: b.balda, estado: b.estado, veces: 1 }));
        if (altas.length || bajas.length) this.state.novedades = { primeraVez: false, generado: new Date().toISOString(), altas, bajas };
      }
      this.files = files.filter(f => safeName(f.name)); this.state.libros = books;
      await this.autoLinkFromMedia();
      this.lastSync = new Date().toISOString(); this.lastError = '';
      if (changed || !fs.existsSync(this.file)) this.save();
      return this.state.libros;
    } catch (e) { this.lastError = e.message; throw e; }
    finally { this.busy = false; }
  }
  async autoLinkFromMedia() {
    if (!this.files.length || !this.state.libros.length) return 0;
    const used = new Set();
    const byKey = new Map();
    for (const b of this.state.libros) {
      for (const n of [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])]) used.add(n);
      const k = keyTitle(b.titulo);
      if (k) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(b); }
    }
    const removed = new Set();
    for (const h of this.state.historial || []) {
      if (h.accion !== 'archivo' || !h.antes || !h.despues) continue;
      for (const f of ['portadas', 'contraportadas']) {
        for (const n of (h.antes[f] || [])) if (!(h.despues[f] || []).includes(n)) removed.add(h.libroId + ':' + n);
      }
      if (h.antes.infoArchivo && !h.despues.infoArchivo) removed.add(h.libroId + ':' + h.antes.infoArchivo);
    }
    const patches = new Map();
    const docFiles = new Map();
    for (const file of this.files) {
      if (used.has(file.name)) continue;
      const m = file.name.match(/^(.*?)\s+0?([123])([a-z])?\.(jpg|jpeg|png|webp|docx|pdf|txt|md)$/i);
      if (!m || m[3]) continue;
      const matches = byKey.get(keyTitle(m[1])) || [];
      if (matches.length !== 1) continue;
      const b = matches[0];
      if (removed.has(b.id + ':' + file.name)) continue;
      const slot = m[2];
      const ext = '.' + m[4].toLowerCase();
      const isImg = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
      const isDoc = ['.docx', '.pdf', '.txt', '.md'].includes(ext);
      if (slot === '1' && isImg && !(b.portadas && b.portadas.length)) {
        const p = patches.get(b.id) || {}; if (!p.portadas) p.portadas = [file.name]; patches.set(b.id, p); used.add(file.name);
      } else if (slot === '2' && isImg && !(b.contraportadas && b.contraportadas.length)) {
        const p = patches.get(b.id) || {}; if (!p.contraportadas) p.contraportadas = [file.name]; patches.set(b.id, p); used.add(file.name);
      } else if (slot === '3' && isDoc && !b.infoArchivo) {
        const p = patches.get(b.id) || {}; if (!p.infoArchivo) { p.infoArchivo = file.name; if (ext === '.docx') docFiles.set(b.id, file); } patches.set(b.id, p); used.add(file.name);
      }
    }
    if (!patches.size) return 0;
    let linked = 0;
    for (const [id, patch] of [...patches.entries()].slice(0, 10)) {
      const idx = this.state.libros.findIndex(b => b.id === id);
      if (idx < 0) continue;
      const before = this.state.libros[idx];
      const docFile = docFiles.get(id);
      if (docFile && this.provider.download) {
        try {
          const buf = await this.provider.download(docFile);
          const fields = await docxFields(buf);
          for (const k of ['paginas', 'sinopsis', 'genero', 'fechaPublicacion']) if (fields[k] && !before[k]) patch[k] = fields[k];
        } catch { /* conserve file association even if docx parsing fails */ }
      }
      try {
        const after = this.provider.patch ? await this.provider.patch(id, patch, before) : { ...before, ...patch };
        this.state.libros[idx] = after;
        linked++;
      } catch { /* retry on next sync if row changed concurrently */ }
    }
    if (linked) this.save();
    return linked;
  }
  sync() { return this.serial(() => this.refresh()); }
  switchProvider(nextProvider, nextSource) {
    return this.serial(async () => {
      this.busy = true;
      try {
        const books = nextProvider.listBooks ? await nextProvider.listBooks() : [];
        const files = await nextProvider.listMedia();
        if (this.state.source !== nextSource && fs.existsSync(this.file)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(this.file, path.join(this.dataDir, 'catalogo-nube-respaldo-' + stamp + '.json'));
        }
        this.provider = nextProvider;
        this.state.source = nextSource;
        this.state.libros = books;
        this.state.novedades = { primeraVez: true, generado: new Date().toISOString(), altas: [], bajas: [] };
        this.files = files.filter(f => safeName(f.name));
        this.lastSync = new Date().toISOString();
        this.lastError = '';
        this.save();
        return { libros: books.length, archivos: this.files.length };
      } finally {
        this.busy = false;
      }
    });
  }
  get(id) { const b = this.state.libros.find(b => b.id === id); if (!b) throw error('Libro no encontrado.', 404); return b; }
  async patchInside(id, changes, expected, action = 'ficha', usuario = '') {
    const patch = cleanBook(changes, { partial: true });
    if (!Object.keys(patch).length) throw error('No hay campos para guardar.');
    if (!expected) throw error('Falta la versión de la ficha. Recarga antes de guardar.', 428);
    const before = this.get(id);
    if (revision(before) !== expected) throw error('Esta ficha ha cambiado. Recarga y revisa los datos.', 409);
    let after;
    if (this.provider.patch) after = await this.provider.patch(id, patch, before);
    else after = { ...before, ...patch };
    this.state.libros[this.state.libros.findIndex(b => b.id === id)] = after;
    // Do not attribute unrelated edits made directly in the sheet to this action.
    const historyBefore = { ...after };
    for (const key of Object.keys(patch)) historyBefore[key] = before[key];
    this.history(action, historyBefore, after, usuario); this.save(); return { ...after, _revision: revision(after) };
  }
  patch(id, changes, expected, usuario = '') { return this.serial(() => this.patchInside(id, changes, expected, 'ficha', usuario)); }
  add(changes, usuario = '') {
    return this.serial(async () => {
      const book = { ...cleanBook({ estado: 'Disponible', fechaEntrada: new Date().toISOString().slice(0, 10), ...changes }), id: crypto.randomUUID(), fila: 0 };
      if (this.provider.add) await this.provider.add(book);
      this.state.libros.push(book); this.history('alta', null, book, usuario); this.save(); return { ...book, _revision: revision(book) };
    });
  }
  import(buffer, usuario = '') {
    return this.serial(async () => {
      if (this.provider.listBooks) throw error('Importa el Excel preparado en OneDrive o Google Sheets. La importación directa corresponde a la alternativa independiente.');
      if (this.state.libros.length) throw error('La importación inicial requiere un catálogo vacío. Conserva una copia y usa un volumen nuevo para sustituir un catálogo completo.', 409);
      const books = await readExcel(buffer); this.state.libros = books; this.history('importacion', null, null, usuario); this.save(); return books.length;
    });
  }
  upload(id, type, buffer, ext, expected, usuario = '') {
    return this.serial(async () => {
      const before = this.get(id);
      if (revision(before) !== expected) throw error('La ficha ha cambiado. Recarga antes de subir el archivo.', 409);
      const images = ['.jpg', '.jpeg', '.png', '.webp']; const docs = ['.docx', '.txt', '.md', '.pdf'];
      if (!(type === 'info' ? docs : ['portada', 'contraportada'].includes(type) ? images : []).includes(ext)) throw error('Formato o tipo de archivo no permitido.');
      if (type !== 'info') {
        try { await require('sharp')(buffer, { limitInputPixels: 40000000 }).metadata(); } catch { throw error('La imagen no es válida o es demasiado grande.'); }
      }
      const name = id + '-' + type + '-' + crypto.randomBytes(6).toString('hex') + ext;
      const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }[ext] || 'text/plain';
      const patch = type === 'info' ? { infoArchivo: name } : { [type === 'portada' ? 'portadas' : 'contraportadas']: [name] };
      if (ext === '.docx') {
        const fields = await docxFields(buffer);
        for (const k of ['paginas', 'sinopsis', 'genero', 'fechaPublicacion']) if (fields[k]) patch[k] = fields[k];
      }
      const prevNames = type === 'info' ? (before.infoArchivo ? [before.infoArchivo] : []) : [...(before[type === 'portada' ? 'portadas' : 'contraportadas'] || [])];
      const file = await this.provider.upload(name, buffer, mime); this.files.push(file);
      const book = await this.patchInside(id, patch, expected, 'archivo', usuario);
      await this.trashUnused(prevNames);
      return book;
    });
  }
  async trashUnused(names) {
    if (!this.provider.trash || !names?.length) return;
    for (const name of [...new Set(names.filter(Boolean))]) {
      if (this.referenced(name)) continue;
      const matches = this.files.filter(f => f.name === name);
      if (matches.length !== 1) continue;
      try {
        await this.provider.trash(matches[0]);
        this.files = this.files.filter(f => f.id !== matches[0].id || f.name !== matches[0].name);
      } catch { /* non-fatal: file can be cleaned later if provider rejected trash */ }
    }
  }
  async restoreNeeded(names) {
    if (!this.provider.restore || !names?.length) return;
    for (const name of [...new Set(names.filter(Boolean))]) {
      if (this.files.some(f => f.name === name)) continue;
      try {
        const restored = await this.provider.restore(name);
        if (restored) this.files.push(restored);
      } catch { /* non-fatal */ }
    }
  }
  bulk(files, usuario = '') {
    return this.serial(async () => {
      const report = { subidos: 0, asociados: 0, avisos: [] };
      for (const file of files) {
        if (!safeName(file.name) || !/\.(jpg|jpeg|png|webp|docx|pdf|txt|md)$/i.test(file.name)) { report.avisos.push(file.name + ': nombre o formato no admitido.'); continue; }
        if (this.files.some(f => f.name === file.name)) { report.avisos.push(file.name + ': ya existe; usa Cambiar archivo en la ficha.'); continue; }
        const uploaded = await this.provider.upload(file.name, file.buffer, 'application/octet-stream'); this.files.push(uploaded); report.subidos++;
        const stem = file.name.replace(/\.[^.]+$/, ''); const match = stem.match(/^(.*?)\s+0?([123])([a-z])?$/i);
        const candidates = this.state.libros.filter(b => ['portadas', 'contraportadas'].some(k => (b[k] || []).includes(file.name)) || b.infoArchivo === file.name);
        // Exact associations imported from the original project take precedence.
        if (candidates.length) { report.asociados++; continue; }
        const byTitle = match ? this.state.libros.filter(b => keyTitle(b.titulo) === keyTitle(match[1])) : [];
        if (byTitle.length !== 1 || match?.[3]) { report.avisos.push(file.name + ': sin asociación inequívoca; asígnalo desde su ficha.'); continue; }
        const b = byTitle[0], field = match[2] === '1' ? 'portadas' : match[2] === '2' ? 'contraportadas' : 'infoArchivo';
        const patch = { [field]: field === 'infoArchivo' ? file.name : [file.name] };
        await this.patchInside(b.id, patch, revision(b), 'archivo', usuario); report.asociados++;
      }
      this.save(); return report;
    });
  }
  undo(id, usuario = '') {
    return this.serial(async () => {
      const item = this.state.historial.find(h => h.id === id);
      if (!item?.antes || !item.despues || item.deshecho) throw error('Este cambio no se puede deshacer.');
      const current = this.get(item.libroId), changes = {};
      for (const k of Object.keys(cleanBook(item.antes))) if (JSON.stringify(item.antes[k]) !== JSON.stringify(item.despues[k])) changes[k] = item.antes[k];
      assertUnchanged(current, item.despues, changes);
      const toRestore = [...(changes.portadas || []), ...(changes.contraportadas || []), ...(changes.infoArchivo ? [changes.infoArchivo] : [])];
      const toMaybeTrash = [
        ...(Object.hasOwn(changes, 'portadas') ? (current.portadas || []) : []),
        ...(Object.hasOwn(changes, 'contraportadas') ? (current.contraportadas || []) : []),
        ...(Object.hasOwn(changes, 'infoArchivo') && current.infoArchivo ? [current.infoArchivo] : [])
      ].filter(n => !toRestore.includes(n));
      await this.restoreNeeded(toRestore);
      const book = await this.patchInside(current.id, changes, revision(current), 'deshacer', usuario); item.deshecho = true; this.save();
      await this.trashUnused(toMaybeTrash);
      return book;
    });
  }
  removeMedia(id, name, expected, usuario = '') {
    return this.serial(async () => {
      if (!safeName(name)) throw error('Nombre de archivo no válido.');
      const before = this.get(id);
      if (!expected) throw error('Falta la versión de la ficha. Recarga antes de guardar.', 428);
      if (revision(before) !== expected) throw error('La ficha ha cambiado. Recarga antes de quitar el archivo.', 409);
      const patch = {};
      if ((before.portadas || []).includes(name)) patch.portadas = before.portadas.filter(n => n !== name);
      if ((before.contraportadas || []).includes(name)) patch.contraportadas = before.contraportadas.filter(n => n !== name);
      if (before.infoArchivo === name) patch.infoArchivo = '';
      if (!Object.keys(patch).length) throw error('Ese archivo no está asociado a esta ficha.', 404);
      const book = await this.patchInside(id, patch, expected, 'archivo', usuario);
      await this.trashUnused([name]);
      return book;
    });
  }
  novedades() {
    return this.state.novedades || { primeraVez: true, generado: this.state.generado, altas: [], bajas: [] };
  }
  diagnostico() {
    const fileCounts = new Map();
    for (const f of this.files) fileCounts.set(f.name, (fileCounts.get(f.name) || 0) + 1);
    const faltantes = [], duplicados = [], usados = new Set();
    for (const b of this.state.libros) {
      const refs = [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])];
      for (const name of refs) {
        usados.add(name);
        const count = fileCounts.get(name) || 0;
        if (count === 0) faltantes.push({ id: b.id, texto: b.titulo, detalle: 'Falta en la carpeta: ' + name });
        else if (count > 1) duplicados.push({ id: b.id, texto: b.titulo, detalle: 'Hay ' + count + ' archivos llamados «' + name + '»' });
      }
    }
    const sinAsignar = this.files.filter(f => !usados.has(f.name)).map(f => ({ texto: f.name, detalle: 'No está asociado a ninguna ficha' }));
    const avisos = [];
    if (faltantes.length) avisos.push({ nombre: 'Archivos que faltan en la carpeta', detalle: 'Figuran en la ficha pero no están disponibles en la carpeta configurada.', items: faltantes });
    if (duplicados.length) avisos.push({ nombre: 'Archivos con nombre duplicado', detalle: 'Hay varios archivos con el mismo nombre en la carpeta. Renómbralos para evitar ambigüedad.', items: duplicados });
    if (sinAsignar.length) avisos.push({ nombre: 'Archivos sin asignar', detalle: 'Están subidos en la carpeta pero ningún libro los usa todavía.', items: sinAsignar });
    return { totalArchivos: this.files.length, avisos };
  }
  salud(startedAt) {
    const dirBytes = (dir) => {
      try {
        if (!fs.existsSync(dir)) return 0;
        return fs.readdirSync(dir).reduce((sum, n) => {
          try { const st = fs.statSync(path.join(dir, n)); return sum + (st.isFile() ? st.size : 0); } catch { return sum; }
        }, 0);
      } catch { return 0; }
    };
    const diag = this.diagnostico();
    const totalAvisos = diag.avisos.reduce((n, a) => n + a.items.length, 0);
    const libs = this.state.libros;
    return {
      servidor: { desde: startedAt, node: process.version, proveedor: this.provider.name, independiente: !this.provider.listBooks },
      catalogo: {
        total: libs.length,
        disponibles: libs.filter(b => b.estado === 'Disponible').length,
        prestados: libs.filter(b => b.estado === 'Prestado').length,
        donados: libs.filter(b => b.estado === 'Donado').length,
        conPortada: libs.filter(b => (b.portadas || []).length > 0).length,
        version: this.state.generado,
        actualizando: this.busy,
        ultimaSincronizacion: this.lastSync,
        error: this.lastError || ''
      },
      diagnostico: { totalArchivos: diag.totalArchivos, totalAvisos },
      tamanos: {
        datos: dirBytes(this.dataDir),
        media: dirBytes(path.join(this.dataDir, 'media')),
        cache: dirBytes(path.join(this.dataDir, 'cache'))
      }
    };
  }
  referenced(name) { return this.state.libros.some(b => (b.portadas || []).includes(name) || (b.contraportadas || []).includes(name) || b.infoArchivo === name); }
  async media(name, thumbnail = false) {
    if (!safeName(name) || !this.referenced(name)) throw error('Archivo no encontrado.', 404);
    const matches = this.files.filter(f => f.name === name);
    if (matches.length !== 1) throw error(matches.length ? 'Hay varios archivos con el mismo nombre. Renómbralos en la carpeta.' : 'Este archivo no está en la carpeta configurada.', 404);
    const file = matches[0]; if (file.size > 30 * 1024 * 1024) throw error('El archivo supera 30 MB.');
    const key = crypto.createHash('sha256').update(name + ':' + file.tag + ':' + thumbnail).digest('hex');
    const cacheDir = path.join(this.dataDir, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, key);
    if (fs.existsSync(cacheFile)) return fs.readFileSync(cacheFile);
    let buffer = await this.provider.download(file);
    if (buffer.length > 30 * 1024 * 1024) throw error('El archivo supera 30 MB.');
    if (thumbnail) buffer = await require('sharp')(buffer, { limitInputPixels: 40000000 }).rotate().resize({ width: 320, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
    fs.writeFileSync(cacheFile, buffer);
    // Bound generated caches on the persistent volume (originals remain at the provider).
    const entries = fs.readdirSync(cacheDir); if (entries.length > 8000) { const old = entries.map(n => ({ n, t: fs.statSync(path.join(cacheDir, n)).mtimeMs })).sort((a, b) => a.t - b.t); for (const f of old.slice(0, 500)) fs.unlinkSync(path.join(cacheDir, f.n)); }
    return buffer;
  }
}
module.exports = { Catalogo };
