'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { error, cleanBook, revision, readJson, atomic, assertUnchanged, readExcel, safeName, norm, keyTitle, docxFields, buildDocx, docBaseName, titleFromFileBase, sameVolume, parseMediaFile, titleSimilarity, EXTRA_FIELDS } = require('./modelo.cjs');
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX_FIELDS = ['titulo', 'autor', 'editorial', 'paginas', 'genero', 'fechaPublicacion', 'sinopsis'];
const DOCX_EXTRA = ['paginas', 'genero', 'fechaPublicacion', 'sinopsis'];
const MEDIA_NAME_RE = /^(.*?)\s+0?([123])([a-z])?\.(jpg|jpeg|png|webp|docx|pdf|txt|md)$/i;
const IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const DOC_EXTS = new Set(['.docx', '.pdf', '.txt', '.md']);
const STATE_RANK = { Disponible: 0, Prestado: 1, '': 2, Donado: 3 };
const normMatch = (a, b) => {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  return na === nb || (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na)));
};
const stateScore = b => 3 - (STATE_RANK[b?.estado || ''] ?? 2);
const variantRank = v => !v ? 0 : (/^[a-z]$/.test(v) ? 1 + v.charCodeAt(0) - 97 : 40);
class Catalogo {
  constructor(provider, dataDir, source, options = {}) {
    this.provider = provider; this.dataDir = dataDir; this.file = path.join(dataDir, 'catalogo-nube.json');
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.cacheMaxBytes = options.cacheMaxBytes ? Number(options.cacheMaxBytes) : Math.max(10, Number(options.cacheMaxMb) || 250) * 1024 * 1024;
    this.diskLimitBytes = Number(options.diskLimitMb) > 0 ? Number(options.diskLimitMb) * 1024 * 1024 : 0;
    this.state = readJson(this.file, { source, libros: [], historial: [], metaLibros: {}, generado: new Date().toISOString() });
    if (this.state.source !== source) throw error('Esta carpeta de datos pertenece a otra alternativa o catálogo. Usa un volumen distinto para cada configuración.', 500);
    if (!this.state.metaLibros || typeof this.state.metaLibros !== 'object') this.state.metaLibros = {};
    this.backfillMeta();
    this.queue = Promise.resolve(); this.files = []; this.skippedDocs = new Set(); this.docxCache = new Map(); this.lastError = ''; this.lastSync = ''; this.busy = false;
  }
  backfillMeta() {
    const meta = this.state.metaLibros;
    for (const h of [...(this.state.historial || [])].reverse()) {
      if (!h.libroId) continue;
      if (h.accion === 'alta' && !meta[h.libroId]) {
        meta[h.libroId] = { origen: 'web', creadoPor: String(h.usuario || ''), creadoEn: h.fecha || '', modificadoPor: String(h.usuario || ''), modificadoEn: h.fecha || '' };
      } else if (h.usuario) {
        const cur = meta[h.libroId] || { origen: 'hoja', creadoPor: '', creadoEn: '', modificadoPor: '', modificadoEn: '' };
        cur.modificadoPor = String(h.usuario);
        cur.modificadoEn = h.fecha || cur.modificadoEn;
        meta[h.libroId] = cur;
      }
    }
    for (const b of this.state.libros || []) {
      if (!meta[b.id]) meta[b.id] = { origen: 'hoja', creadoPor: '', creadoEn: b.fechaEntrada || '', modificadoPor: '', modificadoEn: '' };
    }
  }
  metaOf(id) {
    return this.state.metaLibros[id] || { origen: 'hoja', creadoPor: '', creadoEn: '', modificadoPor: '', modificadoEn: '' };
  }
  serial(work) { const result = this.queue.then(work); this.queue = result.catch(() => {}); return result; }
  save() { this.state.generado = new Date().toISOString(); atomic(this.file, this.state); if (this.onChange) try { this.onChange(this.state.generado); } catch {} }
  publicBooks({ includeMeta = false } = {}) {
    return this.state.libros.map(b => includeMeta
      ? { ...b, _revision: revision(b), _meta: this.metaOf(b.id) }
      : { ...b, _revision: revision(b) });
  }
  history(action, before, after, usuario = '') {
    this.state.historial.unshift({ id: crypto.randomUUID(), fecha: new Date().toISOString(), accion: action, usuario: String(usuario || ''), titulo: (after || before)?.titulo, libroId: (after || before)?.id, antes: before, despues: after });
    this.state.historial = this.state.historial.slice(0, 1500);
  }
  hasExtras(b) {
    return EXTRA_FIELDS.some(k => Array.isArray(b[k]) ? b[k].length > 0 : Boolean(b[k]));
  }
  mergeLocalExtras(prevBooks, nextBooks) {
    if (!this.provider.simpleSheet || !prevBooks?.length) return;
    const byId = new Map();
    const bySig = new Map();
    const sigOf = b => keyTitle(b.titulo) + '|' + norm(b.autor) + '|' + norm(b.editorial);
    for (const p of prevBooks) {
      if (!this.hasExtras(p)) continue;
      byId.set(p.id, p);
      const s = sigOf(p);
      if (!bySig.has(s)) bySig.set(s, []);
      bySig.get(s).push(p);
    }
    const matchedPrev = new Set();
    const pendingNext = [];
    for (const b of nextBooks) {
      const same = byId.get(b.id);
      if (same && keyTitle(same.titulo) === keyTitle(b.titulo)) {
        for (const k of EXTRA_FIELDS) b[k] = Array.isArray(same[k]) ? [...same[k]] : same[k];
        matchedPrev.add(same);
      } else {
        pendingNext.push(b);
      }
    }
    for (const b of pendingNext) {
      const candidates = (bySig.get(sigOf(b)) || []).filter(p => !matchedPrev.has(p));
      if (candidates.length === 1) {
        const prev = candidates[0];
        for (const k of EXTRA_FIELDS) b[k] = Array.isArray(prev[k]) ? [...prev[k]] : prev[k];
        matchedPrev.add(prev);
        if (this.state.metaLibros[prev.id] && !this.state.metaLibros[b.id]) this.state.metaLibros[b.id] = this.state.metaLibros[prev.id];
      }
    }
  }
  async refresh() {
    this.busy = true;
    try {
      // Validate all external data before replacing the last working snapshot.
      const prevBooks = this.state.libros;
      const books = this.provider.listBooks ? await this.provider.listBooks() : this.state.libros;
      if (this.provider.listBooks && this.provider.simpleSheet) this.mergeLocalExtras(prevBooks, books);
      const files = await this.provider.listMedia();
      const changed = JSON.stringify(this.state.libros) !== JSON.stringify(books) || JSON.stringify(this.files) !== JSON.stringify(files);
      if (this.provider.listBooks && prevBooks.length && JSON.stringify(prevBooks) !== JSON.stringify(books)) {
        if (prevBooks.length !== books.length) this.skippedDocs.clear();
        const prevIds = new Set(prevBooks.map(b => b.id));
        const nextIds = new Set(books.map(b => b.id));
        const altas = books.filter(b => !prevIds.has(b.id)).map(b => ({ id: b.id, titulo: b.titulo, autor: b.autor, editorial: b.editorial, signatura: b.signatura, estanteria: b.estanteria, balda: b.balda, estado: b.estado }));
        const bajas = prevBooks.filter(b => !nextIds.has(b.id)).map(b => ({ titulo: b.titulo, autor: b.autor, editorial: b.editorial, signatura: b.signatura, estanteria: b.estanteria, balda: b.balda, estado: b.estado, veces: 1 }));
        if (altas.length || bajas.length) this.state.novedades = { primeraVez: false, generado: new Date().toISOString(), altas, bajas };
      }
      this.files = files.filter(f => safeName(f.name)); this.state.libros = books;
      for (const b of books) {
        if (!this.state.metaLibros[b.id]) this.state.metaLibros[b.id] = { origen: 'hoja', creadoPor: '', creadoEn: b.fechaEntrada || '', modificadoPor: '', modificadoEn: '' };
      }
      await this.autoLinkFromMedia();
      this.lastSync = new Date().toISOString(); this.lastError = '';
      if (changed || !fs.existsSync(this.file)) this.save();
      return this.state.libros;
    } catch (e) { this.lastError = e.message; throw e; }
    finally { this.busy = false; }
  }
  async runPool(items, concurrency, fn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return results;
  }
  async readDocxCached(docFile) {
    if (!docFile || !this.provider.download || !docFile.name.toLowerCase().endsWith('.docx')) return null;
    const cacheKey = (docFile.id || docFile.name) + ':' + (docFile.tag || docFile.size || '');
    if (this.docxCache.has(cacheKey)) return this.docxCache.get(cacheKey);
    try {
      const buf = await this.provider.download(docFile);
      const fields = await docxFields(buf);
      if (this.docxCache.size > 2000) this.docxCache.clear();
      this.docxCache.set(cacheKey, fields);
      return fields;
    } catch { return null; }
  }
  bookHasSiblingVariant(b, g) {
    const existing = [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])];
    for (const n of existing) {
      const p = parseMediaFile(n);
      if (p && p.key === g.key && p.variant === g.variant) return true;
    }
    return false;
  }
  patchForGroup(b, g, removed, existingPatch) {
    const out = {};
    const curP = existingPatch?.portadas || b.portadas || [];
    const curC = existingPatch?.contraportadas || b.contraportadas || [];
    const curD = existingPatch?.infoArchivo || b.infoArchivo || '';
    if (g.img1 && !curP.length && !removed.has(b.id + ':' + g.img1)) out.portadas = [g.img1];
    if (g.img2 && !curC.length && !removed.has(b.id + ':' + g.img2)) out.contraportadas = [g.img2];
    if (g.docFile && !curD && !removed.has(b.id + ':' + g.docFile.name)) out.infoArchivo = g.docFile.name;
    return Object.keys(out).length ? out : null;
  }
  scoreBookGroup(b, g, fields) {
    let score = stateScore(b);
    if (this.bookHasSiblingVariant(b, g)) score += 10;
    if (fields) {
      if (normMatch(fields.editorial, b.editorial)) score += 4;
      if (normMatch(fields.autor, b.autor)) score += 2;
    }
    return score;
  }
  async autoLinkFromMedia({ maxBatch = 10, concurrency = 6 } = {}) {
    if (!this.files.length) return { emparejados: 0, creados: 0, omitidos: 0, pendientes: 0 };
    const fileCounts = new Map();
    for (const f of this.files) fileCounts.set(f.name, (fileCounts.get(f.name) || 0) + 1);
    const used = new Set();
    const byKey = new Map();
    for (const b of this.state.libros) {
      for (const n of [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])]) used.add(n);
      const k = keyTitle(b.titulo);
      if (k) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(b); }
    }
    const removed = new Set();
    const removedDocs = new Set();
    for (const h of this.state.historial || []) {
      if (h.accion !== 'archivo' || !h.antes || !h.despues) continue;
      for (const f of ['portadas', 'contraportadas']) {
        for (const n of (h.antes[f] || [])) if (!(h.despues[f] || []).includes(n)) removed.add(h.libroId + ':' + n);
      }
      if (h.antes.infoArchivo && !h.despues.infoArchivo) {
        removed.add(h.libroId + ':' + h.antes.infoArchivo);
        removedDocs.add(h.antes.infoArchivo);
      }
    }

    // 1. Group unassigned media files by (normalized title key, variant)
    const groupsById = new Map();
    for (const file of this.files) {
      if (used.has(file.name) || fileCounts.get(file.name) > 1) continue;
      const p = parseMediaFile(file.name);
      if (!p) continue;
      const valid = (p.slot === '1' && p.isImg) || (p.slot === '2' && p.isImg) || (p.slot === '3' && p.isDoc);
      if (!valid) continue;
      const gid = p.key + '|' + p.variant;
      let g = groupsById.get(gid);
      if (!g) { g = { id: gid, key: p.key, variant: p.variant, baseName: p.baseName, img1: null, img2: null, docFile: null }; groupsById.set(gid, g); }
      if (p.slot === '1' && !g.img1) { g.img1 = file.name; g.baseName = p.baseName; }
      else if (p.slot === '2' && !g.img2) { g.img2 = file.name; }
      else if (p.slot === '3' && !g.docFile) { g.docFile = file; if (!g.img1) g.baseName = p.baseName; }
    }

    const patches = new Map(); // bookId -> patch object
    const docFiles = new Map(); // bookId -> docFile
    const docFieldsByBook = new Map(); // bookId -> already parsed fields
    const assignedGroups = new Set();
    const exactFamilies = new Map(); // key -> [groups]
    const unmatchedGroups = [];

    for (const g of groupsById.values()) {
      const matches = byKey.get(g.key) || [];
      if (matches.length === 1) {
        const b = matches[0];
        const p = this.patchForGroup(b, g, removed, patches.get(b.id));
        if (p) {
          patches.set(b.id, { ...(patches.get(b.id) || {}), ...p });
          if (p.infoArchivo && g.docFile && g.docFile.name.toLowerCase().endsWith('.docx')) docFiles.set(b.id, g.docFile);
          assignedGroups.add(g.id);
        }
      } else if (matches.length > 1) {
        if (!exactFamilies.has(g.key)) exactFamilies.set(g.key, []);
        exactFamilies.get(g.key).push(g);
      } else {
        unmatchedGroups.push(g);
      }
    }

    // 2. Resolve repeated-title families (prioritize active books, sibling variants, and docx editorial/author)
    const disambigDocs = [];
    const familyPlan = [];
    let familyDocBudget = Math.max(0, maxBatch - patches.size);
    for (const [k, fGroups] of exactFamilies.entries()) {
      const candidates = byKey.get(k) || [];
      const usableGroups = fGroups.filter(g => candidates.some(b => this.patchForGroup(b, g, removed, patches.get(b.id))));
      if (!usableGroups.length) continue;
      usableGroups.sort((a, b) => variantRank(a.variant) - variantRank(b.variant) || a.variant.localeCompare(b.variant));
      // Only download docx for disambiguation if multiple candidates compete in the same state tier
      const activeCands = candidates.filter(b => b.estado !== 'Donado');
      const needsDocx = (usableGroups.length > 1 || activeCands.length > 1 || (!activeCands.length && candidates.length > 1));
      const docsToRead = [];
      if (needsDocx) {
        for (const g of usableGroups) {
          if (g.docFile && g.docFile.name.toLowerCase().endsWith('.docx')) docsToRead.push(g);
        }
      }
      if (docsToRead.length && familyDocBudget <= 0) {
        familyPlan.push({ k, candidates, usableGroups, deferred: true });
        continue;
      }
      familyDocBudget -= docsToRead.length;
      for (const g of docsToRead) disambigDocs.push(g);
      familyPlan.push({ k, candidates, usableGroups, deferred: false });
    }
    const disambigFields = new Map();
    if (disambigDocs.length) {
      const parsed = await this.runPool(disambigDocs, concurrency, g => this.readDocxCached(g.docFile));
      disambigDocs.forEach((g, idx) => { if (parsed[idx]) disambigFields.set(g.id, parsed[idx]); });
    }
    let deferredFamilyGroups = 0;
    for (const fam of familyPlan) {
      if (fam.deferred) { deferredFamilyGroups += fam.usableGroups.length; continue; }
      const pairs = [];
      for (let bi = 0; bi < fam.candidates.length; bi++) {
        const b = fam.candidates[bi];
        for (let gi = 0; gi < fam.usableGroups.length; gi++) {
          const g = fam.usableGroups[gi];
          const p = this.patchForGroup(b, g, removed, patches.get(b.id));
          if (!p) continue;
          const fields = disambigFields.get(g.id) || null;
          pairs.push({ b, bi, g, gi, score: this.scoreBookGroup(b, g, fields), fields });
        }
      }
      pairs.sort((x, y) => y.score - x.score || variantRank(x.g.variant) - variantRank(y.g.variant) || x.bi - y.bi || x.gi - y.gi);
      const takenBooks = new Set();
      const takenGroups = new Set();
      for (const pair of pairs) {
        if (takenGroups.has(pair.g.id) || takenBooks.has(pair.b.id)) continue;
        const p = this.patchForGroup(pair.b, pair.g, removed, patches.get(pair.b.id));
        if (!p) continue;
        patches.set(pair.b.id, { ...(patches.get(pair.b.id) || {}), ...p });
        if (p.infoArchivo && pair.g.docFile && pair.g.docFile.name.toLowerCase().endsWith('.docx')) {
          docFiles.set(pair.b.id, pair.g.docFile);
          if (pair.fields) docFieldsByBook.set(pair.b.id, pair.fields);
        }
        takenBooks.add(pair.b.id);
        takenGroups.add(pair.g.id);
        assignedGroups.add(pair.g.id);
      }
    }

    // 3. Safe fuzzy matching for minor typos in filenames (before creating new books from 03.docx)
    const allBookKeys = [...byKey.keys()];
    const remainingForCreate = [];
    for (const g of unmatchedGroups) {
      if (assignedGroups.has(g.id)) continue;
      let matchedFuzzy = false;
      if (g.key.length >= 6) {
        const minSim = g.key.length >= 10 ? 0.85 : 0.86;
        let bestKey = '', bestSim = 0, secondSim = 0;
        for (const bk of allBookKeys) {
          if (!sameVolume(g.key, bk)) continue;
          const sim = titleSimilarity(g.key, bk);
          if (sim < minSim) continue;
          const cands = byKey.get(bk) || [];
          if (!cands.some(b => this.patchForGroup(b, g, removed, patches.get(b.id)))) continue;
          if (sim > bestSim) {
            if (bestKey && bestKey !== bk) secondSim = Math.max(secondSim, bestSim);
            bestSim = sim;
            bestKey = bk;
          } else if (bk !== bestKey && sim > secondSim) {
            secondSim = sim;
          }
        }
        if (bestKey && secondSim < bestSim - 0.03) {
          const cands = (byKey.get(bestKey) || [])
            .map((b, idx) => ({ b, idx, p: this.patchForGroup(b, g, removed, patches.get(b.id)) }))
            .filter(x => x.p)
            .sort((x, y) => this.scoreBookGroup(y.b, g, null) - this.scoreBookGroup(x.b, g, null) || x.idx - y.idx);
          if (cands.length) {
            const target = cands[0];
            patches.set(target.b.id, { ...(patches.get(target.b.id) || {}), ...target.p });
            if (target.p.infoArchivo && g.docFile && g.docFile.name.toLowerCase().endsWith('.docx')) docFiles.set(target.b.id, g.docFile);
            assignedGroups.add(g.id);
            matchedFuzzy = true;
          }
        }
      }
      if (!matchedFuzzy && g.variant === '' && g.docFile && g.docFile.name.toLowerCase().endsWith('.docx')) {
        const docKey = (g.docFile.id || '') + ':' + g.docFile.name;
        if (!removedDocs.has(g.docFile.name) && !this.skippedDocs.has(docKey)) remainingForCreate.push(g);
      }
    }

    const canCreate = !this.provider.listBooks || typeof this.provider.add === 'function';
    const creatable = canCreate ? remainingForCreate : [];
    const patchEntries = [...patches.entries()];
    if (!patchEntries.length && !creatable.length && !deferredFamilyGroups) return { emparejados: 0, creados: 0, omitidos: 0, pendientes: 0 };

    let linked = 0, created = 0, skipped = 0;
    const patchBatch = patchEntries.slice(0, maxBatch);
    const patchDocs = await this.runPool(patchBatch, concurrency, async ([id]) => {
      if (docFieldsByBook.has(id)) return docFieldsByBook.get(id);
      return this.readDocxCached(docFiles.get(id));
    });
    for (let i = 0; i < patchBatch.length; i++) {
      const [id, patch] = patchBatch[i];
      const idx = this.state.libros.findIndex(b => b.id === id);
      if (idx < 0) continue;
      const before = this.state.libros[idx];
      const fields = patchDocs[i];
      if (fields) {
        for (const k of ['autor', 'editorial', 'paginas', 'sinopsis', 'genero', 'fechaPublicacion']) if (fields[k] && !before[k]) patch[k] = fields[k];
      }
      try {
        const after = this.provider.patch ? await this.provider.patch(id, patch, before) : { ...before, ...patch };
        this.state.libros[idx] = after;
        linked++;
      } catch { /* retry on next sync if row changed concurrently */ }
    }

    const createBudget = Math.max(0, maxBatch - patchBatch.length);
    const createBatch = creatable.slice(0, createBudget);
    const createDocs = await this.runPool(createBatch, concurrency, g => this.readDocxCached(g.docFile));
    const toCreate = [];
    const hoy = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < createBatch.length; i++) {
      const g = createBatch[i];
      const fields = createDocs[i] || {};
      const titleFromDoc = String(fields.titulo || '').trim();
      const docKey = (g.docFile.id || '') + ':' + g.docFile.name;
      if (titleFromDoc) {
        const existingMatches = byKey.get(keyTitle(titleFromDoc)) || [];
        if (existingMatches.length) {
          const best = existingMatches
            .map((b, idx) => ({ b, idx, p: this.patchForGroup(b, g, removed, null) }))
            .filter(x => x.p)
            .sort((x, y) => this.scoreBookGroup(y.b, g, fields) - this.scoreBookGroup(x.b, g, fields) || x.idx - y.idx)[0];
          if (best) {
            const idx = this.state.libros.findIndex(b => b.id === best.b.id);
            if (idx >= 0) {
              const before = this.state.libros[idx];
              const patch = { ...best.p };
              if (patch.infoArchivo) {
                for (const k of ['autor', 'editorial', 'paginas', 'sinopsis', 'genero', 'fechaPublicacion']) if (fields[k] && !before[k]) patch[k] = fields[k];
              }
              try {
                const after = this.provider.patch ? await this.provider.patch(before.id, patch, before) : { ...before, ...patch };
                this.state.libros[idx] = after;
                linked++;
              } catch { /* retry later */ }
            }
          } else {
            this.skippedDocs.add(docKey);
            skipped++;
          }
          continue;
        }
      }
      const titulo = titleFromDoc || titleFromFileBase(g.baseName);
      if (!titulo || byKey.has(keyTitle(titulo))) {
        this.skippedDocs.add(docKey);
        skipped++;
        continue;
      }
      const book = {
        ...cleanBook({
          titulo,
          autor: fields.autor || '',
          editorial: fields.editorial || '',
          paginas: fields.paginas || '',
          sinopsis: fields.sinopsis || '',
          genero: fields.genero || '',
          fechaPublicacion: fields.fechaPublicacion || '',
          estado: 'Disponible',
          fechaEntrada: hoy,
          portadas: g.img1 ? [g.img1] : [],
          contraportadas: g.img2 ? [g.img2] : [],
          infoArchivo: g.docFile.name
        }),
        id: crypto.randomUUID(),
        fila: 0
      };
      for (const tk of new Set([g.key, keyTitle(book.titulo)].filter(Boolean))) {
        if (!byKey.has(tk)) byKey.set(tk, []);
        byKey.get(tk).push(book);
      }
      toCreate.push(book);
    }
    if (toCreate.length) {
      const now = new Date().toISOString();
      if (typeof this.provider.addMany === 'function' && toCreate.length > 1) {
        try {
          const added = (await this.provider.addMany(toCreate)) || toCreate;
          for (const book of added) {
            this.state.libros.push(book);
            this.state.metaLibros[book.id] = { origen: 'hoja', creadoPor: '', creadoEn: now, modificadoPor: '', modificadoEn: '' };
            created++;
          }
        } catch {
          for (let book of toCreate) {
            try {
              if (this.provider.add) book = (await this.provider.add(book)) || book;
              this.state.libros.push(book);
              this.state.metaLibros[book.id] = { origen: 'hoja', creadoPor: '', creadoEn: now, modificadoPor: '', modificadoEn: '' };
              created++;
            } catch { /* retry on next sync */ }
          }
        }
      } else {
        for (let book of toCreate) {
          try {
            if (this.provider.add) book = (await this.provider.add(book)) || book;
            this.state.libros.push(book);
            this.state.metaLibros[book.id] = { origen: 'hoja', creadoPor: '', creadoEn: now, modificadoPor: '', modificadoEn: '' };
            created++;
          } catch { /* retry on next sync if provider rejected add */ }
        }
      }
    }
    if (linked || created) this.save();
    const pendientes = Math.max(0, patchEntries.length - patchBatch.length) + Math.max(0, creatable.length - createBatch.length) + deferredFamilyGroups;
    return { emparejados: linked, creados: created, omitidos: skipped, pendientes };
  }
  linkPending({ timeBudgetMs = 20000, continuar = false } = {}) {
    return this.serial(async () => {
      this.busy = true;
      try {
        const started = Date.now();
        if (!continuar || !this.files.length) {
          const prevBooks = this.state.libros;
          if (this.provider.listBooks) {
            const nextBooks = await this.provider.listBooks();
            if (this.provider.simpleSheet) this.mergeLocalExtras(prevBooks, nextBooks);
            this.state.libros = nextBooks;
          }
          this.files = (await this.provider.listMedia()).filter(f => safeName(f.name));
        }
        let total = 0, created = 0, skipped = 0, pending = 0;
        for (let round = 0; round < 120; round++) {
          const res = await this.autoLinkFromMedia({ maxBatch: 40, concurrency: 6 });
          total += res.emparejados;
          created += res.creados || 0;
          skipped += res.omitidos || 0;
          pending = res.pendientes;
          if ((!res.emparejados && !(res.creados || 0) && !(res.omitidos || 0)) || !pending) break;
          if (timeBudgetMs > 0 && (Date.now() - started) >= timeBudgetMs) break;
        }
        this.lastSync = new Date().toISOString();
        this.lastError = '';
        return { emparejados: total, creados: created, omitidos: skipped, pendientes: pending };
      } catch (e) { this.lastError = e.message; throw e; }
      finally { this.busy = false; }
    });
  }
  async syncDocx(book, { createIfMissing = false } = {}) {
    if (!this.provider.upload) return null;
    const info = String(book.infoArchivo || '');
    if (info && !info.toLowerCase().endsWith('.docx')) return null;
    const buffer = await buildDocx(book);
    if (info) {
      const matches = this.files.filter(f => f.name === info);
      if (matches.length === 1 && this.provider.update) {
        const updated = await this.provider.update(matches[0], buffer, DOCX_MIME);
        const idx = this.files.findIndex(f => f.id === matches[0].id && f.name === matches[0].name);
        if (idx >= 0) this.files[idx] = updated;
        return { archivo: info, nuevo: false };
      }
      if (!matches.length && createIfMissing) {
        const uploaded = await this.provider.upload(info, buffer, DOCX_MIME);
        this.files.push(uploaded);
        return { archivo: uploaded.name, nuevo: false };
      }
      return null;
    }
    if (!createIfMissing) return null;
    const name = this.chooseMediaName(book, 'info', '.docx');
    const created = await this.provider.upload(name, buffer, DOCX_MIME);
    this.files.push(created);
    return { archivo: created.name, nuevo: true };
  }
  chooseMediaName(book, type, ext) {
    const slot = type === 'portada' ? '01' : type === 'contraportada' ? '02' : '03';
    const base = docBaseName(book) || 'libro';
    const taken = new Set(this.files.map(f => f.name.toLowerCase()));
    for (const b of this.state.libros) {
      for (const n of [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])]) taken.add(n.toLowerCase());
    }
    const suffixes = ['', ...'abcdefghijklmnopqrstuvwxyz'.split('')];
    for (const s of suffixes) {
      const candidate = base + ' ' + slot + s + ext;
      if (safeName(candidate) && !taken.has(candidate.toLowerCase())) return candidate;
    }
    return book.id + '-' + type + '-' + crypto.randomBytes(6).toString('hex') + ext;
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
        if (this.state.source !== nextSource) this.state.metaLibros = {};
        this.state.source = nextSource;
        this.state.libros = books;
        this.skippedDocs.clear();
        this.docxCache.clear();
        for (const b of books) {
          if (!this.state.metaLibros[b.id]) this.state.metaLibros[b.id] = { origen: 'hoja', creadoPor: '', creadoEn: b.fechaEntrada || '', modificadoPor: '', modificadoEn: '' };
        }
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
    const idx = this.state.libros.findIndex(b => b.id === id);
    this.state.libros[idx] = after;
    if (action === 'ficha' || action === 'deshacer') {
      const docxChanged = DOCX_FIELDS.some(k => String(before[k] ?? '') !== String(after[k] ?? ''));
      if (docxChanged) {
        const hasExtra = DOCX_EXTRA.some(k => Boolean(after[k]));
        const hasDocx = Boolean(after.infoArchivo && after.infoArchivo.toLowerCase().endsWith('.docx'));
        if (hasDocx || (!after.infoArchivo && hasExtra)) {
          try {
            const synced = await this.syncDocx(after, { createIfMissing: !after.infoArchivo && hasExtra });
            if (synced?.nuevo && synced.archivo) {
              after = this.provider.patch ? await this.provider.patch(id, { infoArchivo: synced.archivo }, after) : { ...after, infoArchivo: synced.archivo };
              this.state.libros[idx] = after;
            }
          } catch { /* non-fatal: keep sheet edit even if docx sync fails */ }
        }
      }
    }
    // Do not attribute unrelated edits made directly in the sheet to this action.
    const historyBefore = { ...after };
    for (const key of Object.keys(patch)) historyBefore[key] = before[key];
    if (after.infoArchivo !== before.infoArchivo && !Object.hasOwn(patch, 'infoArchivo')) historyBefore.infoArchivo = before.infoArchivo;
    const now = new Date().toISOString();
    const curMeta = this.state.metaLibros[id] || { origen: 'hoja', creadoPor: '', creadoEn: after.fechaEntrada || '', modificadoPor: '', modificadoEn: '' };
    if (usuario) { curMeta.modificadoPor = String(usuario); curMeta.modificadoEn = now; }
    this.state.metaLibros[id] = curMeta;
    this.history(action, historyBefore, after, usuario); this.save(); return { ...after, _revision: revision(after), _meta: curMeta };
  }
  patch(id, changes, expected, usuario = '') { return this.serial(() => this.patchInside(id, changes, expected, 'ficha', usuario)); }
  add(changes, usuario = '') {
    return this.serial(async () => {
      let book = { ...cleanBook({ estado: 'Disponible', fechaEntrada: new Date().toISOString().slice(0, 10), ...changes }), id: crypto.randomUUID(), fila: 0 };
      if (!book.infoArchivo && DOCX_EXTRA.some(k => Boolean(book[k]))) {
        try {
          const synced = await this.syncDocx(book, { createIfMissing: true });
          if (synced?.archivo) book.infoArchivo = synced.archivo;
        } catch { /* non-fatal */ }
      }
      if (this.provider.add) book = (await this.provider.add(book)) || book;
      const now = new Date().toISOString();
      const meta = { origen: 'web', creadoPor: String(usuario || ''), creadoEn: now, modificadoPor: String(usuario || ''), modificadoEn: now };
      this.state.metaLibros[book.id] = meta;
      this.state.libros.push(book); this.history('alta', null, book, usuario); this.save(); return { ...book, _revision: revision(book), _meta: meta };
    });
  }
  removeBook(id, expected, usuario = '') {
    return this.serial(async () => {
      const before = this.get(id);
      if (!expected) throw error('Falta la versión de la ficha. Recarga antes de eliminar.', 428);
      if (revision(before) !== expected) throw error('Esta ficha ha cambiado. Recarga y revisa los datos antes de eliminar.', 409);
      if (this.provider.remove) await this.provider.remove(id, before);
      const oldMeta = this.state.metaLibros[before.id];
      this.state.libros = this.state.libros.filter(b => b.id !== id);
      if (this.provider.simpleSheet && before.fila > 0) {
        const nextMeta = { ...this.state.metaLibros };
        delete nextMeta[before.id];
        for (const b of this.state.libros) {
          if (b.fila > before.fila) {
            const prevId = b.id;
            b.fila -= 1;
            b.id = 'r' + b.fila;
            if (Object.hasOwn(this.state.metaLibros, prevId)) {
              nextMeta[b.id] = this.state.metaLibros[prevId];
              if (prevId !== b.id && !this.state.libros.some(x => x.id === prevId)) delete nextMeta[prevId];
            }
          }
        }
        this.state.metaLibros = nextMeta;
      } else {
        delete this.state.metaLibros[before.id];
      }
      const mediaNames = [...(before.portadas || []), ...(before.contraportadas || []), ...(before.infoArchivo ? [before.infoArchivo] : [])];
      if (mediaNames.length && !this.files.length && this.provider.listMedia) {
        try { this.files = (await this.provider.listMedia()).filter(f => safeName(f.name)); } catch { /* non-fatal */ }
      }
      this.history('baja', { ...before, _meta: oldMeta || null }, null, usuario);
      this.save();
      const cacheTargets = [];
      for (const name of mediaNames) {
        if (this.referenced(name)) continue;
        for (const f of this.files) {
          if (f.name === name) cacheTargets.push({ name, tag: f.tag });
        }
      }
      await this.trashUnused(mediaNames);
      for (const { name, tag } of cacheTargets) {
        for (const thumb of [false, true]) {
          const key = crypto.createHash('sha256').update(name + ':' + tag + ':' + thumb).digest('hex');
          const p = path.join(this.dataDir, 'cache', key);
          try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ }
        }
      }
      return { eliminado: id, titulo: before.titulo };
    });
  }
  import(buffer, usuario = '') {
    return this.serial(async () => {
      if (this.provider.listBooks) throw error('Importa el Excel preparado en OneDrive o Google Sheets. La importación directa corresponde a la alternativa independiente.');
      if (this.state.libros.length) throw error('La importación inicial requiere un catálogo vacío. Conserva una copia y usa un volumen nuevo para sustituir un catálogo completo.', 409);
      const books = await readExcel(buffer); this.state.libros = books;
      for (const b of books) this.state.metaLibros[b.id] = { origen: 'hoja', creadoPor: '', creadoEn: b.fechaEntrada || '', modificadoPor: '', modificadoEn: '' };
      this.history('importacion', null, null, usuario); this.save(); return books.length;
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
      const name = this.chooseMediaName(before, type, ext);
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
      const report = { subidos: 0, asociados: 0, creados: 0, avisos: [] };
      const unmatched = [];
      for (const file of files) {
        if (!safeName(file.name) || file.name.startsWith('~$') || !/\.(jpg|jpeg|png|webp|docx|pdf|txt|md)$/i.test(file.name)) { report.avisos.push(file.name + ': nombre o formato no admitido.'); continue; }
        if (this.files.some(f => f.name === file.name)) { report.avisos.push(file.name + ': ya existe; usa Cambiar archivo en la ficha.'); continue; }
        const uploaded = await this.provider.upload(file.name, file.buffer, 'application/octet-stream'); this.files.push(uploaded); report.subidos++;
        const match = file.name.match(MEDIA_NAME_RE);
        const candidates = this.state.libros.filter(b => ['portadas', 'contraportadas'].some(k => (b[k] || []).includes(file.name)) || b.infoArchivo === file.name);
        // Exact associations imported from the original project take precedence.
        if (candidates.length) { report.asociados++; continue; }
        if (!match || match[3]) { report.avisos.push(file.name + ': sin asociación inequívoca; asígnalo desde su ficha.'); continue; }
        const k = keyTitle(match[1]);
        const byTitle = k ? this.state.libros.filter(b => keyTitle(b.titulo) === k) : [];
        if (byTitle.length > 1 || !k) { report.avisos.push(file.name + ': sin asociación inequívoca; asígnalo desde su ficha.'); continue; }
        if (byTitle.length === 1) {
          const b = byTitle[0];
          const ext = '.' + match[4].toLowerCase();
          const field = match[2] === '1' && IMG_EXTS.has(ext) ? 'portadas' : match[2] === '2' && IMG_EXTS.has(ext) ? 'contraportadas' : match[2] === '3' && DOC_EXTS.has(ext) ? 'infoArchivo' : '';
          if (!field) { report.avisos.push(file.name + ': formato no corresponde al número ' + match[2] + '.'); continue; }
          const patch = { [field]: field === 'infoArchivo' ? file.name : [file.name] };
          if (field === 'infoArchivo' && ext === '.docx') {
            try {
              const fields = await docxFields(file.buffer);
              for (const fk of ['autor', 'editorial', 'paginas', 'sinopsis', 'genero', 'fechaPublicacion']) if (fields[fk] && !b[fk]) patch[fk] = fields[fk];
            } catch { /* keep file association even if docx parsing fails */ }
          }
          await this.patchInside(b.id, patch, revision(b), 'archivo', usuario); report.asociados++;
        } else {
          unmatched.push({ file, key: k, baseName: match[1].trim(), slot: match[2], ext: '.' + match[4].toLowerCase() });
        }
      }
      if (unmatched.length) {
        const canCreate = !this.provider.listBooks || typeof this.provider.add === 'function';
        const used = new Set();
        const existingKeys = new Set();
        for (const b of this.state.libros) {
          for (const n of [...(b.portadas || []), ...(b.contraportadas || []), ...(b.infoArchivo ? [b.infoArchivo] : [])]) used.add(n);
          const tk = keyTitle(b.titulo);
          if (tk) existingKeys.add(tk);
        }
        const groups = new Map();
        for (const u of unmatched) {
          let g = groups.get(u.key);
          if (!g) { g = { key: u.key, baseName: u.baseName, img1: null, img2: null, docItem: null, items: [] }; groups.set(u.key, g); }
          g.items.push(u);
          if (u.slot === '1' && IMG_EXTS.has(u.ext) && !g.img1) { g.img1 = u.file.name; g.baseName = u.baseName; }
          else if (u.slot === '2' && IMG_EXTS.has(u.ext) && !g.img2) { g.img2 = u.file.name; }
          else if (u.slot === '3' && u.ext === '.docx' && !g.docItem) { g.docItem = u; if (!g.img1) g.baseName = u.baseName; }
        }
        // Also pick up any unused 01/02 covers already in the folder for groups that now have a 03.docx.
        for (const g of groups.values()) {
          if (!g.docItem) continue;
          for (const f of this.files) {
            if (used.has(f.name) || f.name.startsWith('~$')) continue;
            const fm = f.name.match(MEDIA_NAME_RE);
            if (!fm || fm[3] || keyTitle(fm[1]) !== g.key) continue;
            const fext = '.' + fm[4].toLowerCase();
            if (fm[2] === '1' && IMG_EXTS.has(fext) && !g.img1) { g.img1 = f.name; g.baseName = fm[1].trim(); }
            else if (fm[2] === '2' && IMG_EXTS.has(fext) && !g.img2) { g.img2 = f.name; }
          }
        }
        for (const g of groups.values()) {
          let created = false;
          if (canCreate && g.docItem) {
            let fields = {};
            try { fields = await docxFields(g.docItem.file.buffer); } catch { /* fall back to filename title */ }
            const titleFromDoc = String(fields.titulo || '').trim();
            const titulo = titleFromDoc || titleFromFileBase(g.baseName);
            const dupDoc = titleFromDoc && existingKeys.has(keyTitle(titleFromDoc));
            const dupTitle = !titulo || existingKeys.has(keyTitle(titulo));
            if (!dupDoc && !dupTitle) {
              const hoy = new Date().toISOString().slice(0, 10);
              let book = {
                ...cleanBook({
                  titulo,
                  autor: fields.autor || '',
                  editorial: fields.editorial || '',
                  paginas: fields.paginas || '',
                  sinopsis: fields.sinopsis || '',
                  genero: fields.genero || '',
                  fechaPublicacion: fields.fechaPublicacion || '',
                  estado: 'Disponible',
                  fechaEntrada: hoy,
                  portadas: g.img1 ? [g.img1] : [],
                  contraportadas: g.img2 ? [g.img2] : [],
                  infoArchivo: g.docItem.file.name
                }),
                id: crypto.randomUUID(),
                fila: 0
              };
              if (this.provider.add) book = (await this.provider.add(book)) || book;
              const now = new Date().toISOString();
              const meta = { origen: 'web', creadoPor: String(usuario || ''), creadoEn: now, modificadoPor: String(usuario || ''), modificadoEn: now };
              this.state.metaLibros[book.id] = meta;
              this.state.libros.push(book);
              this.history('alta', null, book, usuario);
              existingKeys.add(g.key);
              existingKeys.add(keyTitle(book.titulo));
              report.creados++;
              created = true;
              const attached = new Set([g.img1, g.img2, g.docItem.file.name].filter(Boolean));
              for (const u of g.items) {
                if (attached.has(u.file.name)) report.asociados++;
                else report.avisos.push(u.file.name + ': sin asociación inequívoca; asígnalo desde su ficha.');
              }
            }
          }
          if (!created) {
            for (const u of g.items) report.avisos.push(u.file.name + ': sin asociación inequívoca; asígnalo desde su ficha.');
          }
        }
      }
      this.save(); return report;
    });
  }
  undo(id, usuario = '', { isAdmin = true } = {}) {
    return this.serial(async () => {
      const item = this.state.historial.find(h => h.id === id);
      if (item?.accion === 'baja' && item.antes && !item.deshecho) {
        if (!isAdmin) throw error('Solo el administrador puede restaurar libros eliminados.', 403);
        const toRestore = [...(item.antes.portadas || []), ...(item.antes.contraportadas || []), ...(item.antes.infoArchivo ? [item.antes.infoArchivo] : [])];
        await this.restoreNeeded(toRestore);
        let book = { ...cleanBook(item.antes), id: this.provider.simpleSheet ? crypto.randomUUID() : (item.antes.id || crypto.randomUUID()), fila: 0 };
        if (this.provider.add) book = (await this.provider.add(book)) || book;
        const now = new Date().toISOString();
        const restoredMeta = item.antes._meta || { origen: 'web', creadoPor: String(usuario || ''), creadoEn: now, modificadoPor: String(usuario || ''), modificadoEn: now };
        if (usuario) { restoredMeta.modificadoPor = String(usuario); restoredMeta.modificadoEn = now; }
        this.state.metaLibros[book.id] = restoredMeta;
        this.state.libros.push(book);
        item.deshecho = true;
        this.history('deshacer', null, book, usuario);
        this.save();
        return { ...book, _revision: revision(book), _meta: restoredMeta };
      }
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
  assignMedia(id, fileName, type, expected, usuario = '') {
    return this.serial(async () => {
      if (!safeName(fileName)) throw error('Nombre de archivo no válido.');
      if (!['portada', 'contraportada', 'info'].includes(type)) throw error('Tipo de asignación no válido.');
      const before = this.get(id);
      if (!expected) throw error('Falta la versión de la ficha. Recarga antes de guardar.', 428);
      if (revision(before) !== expected) throw error('La ficha ha cambiado. Recarga antes de asignar el archivo.', 409);
      const matches = this.files.filter(f => f.name === fileName);
      if (!matches.length) throw error('Ese archivo no está en la carpeta configurada.', 404);
      if (matches.length > 1) throw error('Hay varios archivos con ese nombre en la carpeta. Renómbralos primero.', 409);
      const ext = path.extname(fileName).toLowerCase();
      const images = ['.jpg', '.jpeg', '.png', '.webp']; const docs = ['.docx', '.pdf', '.txt', '.md'];
      if (!(type === 'info' ? docs : images).includes(ext)) throw error('El formato del archivo no corresponde al tipo elegido.');
      const patch = type === 'info' ? { infoArchivo: fileName } : { [type === 'portada' ? 'portadas' : 'contraportadas']: [fileName] };
      if (type === 'info' && ext === '.docx' && this.provider.download) {
        try {
          const buf = await this.provider.download(matches[0]);
          const fields = await docxFields(buf);
          for (const k of DOCX_EXTRA) if (fields[k] && !before[k]) patch[k] = fields[k];
        } catch { /* keep association even if docx cannot be parsed */ }
      }
      const prevNames = (type === 'info' ? (before.infoArchivo ? [before.infoArchivo] : []) : [...(before[type === 'portada' ? 'portadas' : 'contraportadas'] || [])]).filter(n => n !== fileName);
      const book = await this.patchInside(id, patch, expected, 'archivo', usuario);
      await this.trashUnused(prevNames);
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
  actividad(knownUsers = []) {
    const hace30d = Date.now() - 30 * 86400000;
    const map = new Map();
    const ensure = (u, extra = {}) => {
      const key = String(u || '').trim();
      if (!key) return null;
      const low = key.toLowerCase();
      if (!map.has(low)) {
        map.set(low, { usuario: key, nombre: extra.nombre || '', rol: extra.rol || 'socio', altas: 0, altas30d: 0, ediciones: 0, archivos: 0, ultimaActividad: '' });
      }
      const item = map.get(low);
      if (extra.nombre && !item.nombre) item.nombre = extra.nombre;
      if (extra.rol) item.rol = extra.rol;
      return item;
    };
    const touch = (item, iso) => {
      if (item && iso && (!item.ultimaActividad || iso > item.ultimaActividad)) item.ultimaActividad = iso;
    };
    for (const u of knownUsers) ensure(u.usuario, { nombre: u.nombre, rol: u.rol });

    let totalWeb = 0, totalHoja = 0;
    for (const b of this.state.libros) {
      const m = this.metaOf(b.id);
      if (m.origen === 'web') {
        totalWeb++;
        const item = ensure(m.creadoPor);
        if (item) {
          item.altas++;
          const ts = Date.parse(m.creadoEn);
          if (Number.isFinite(ts) && ts >= hace30d) item.altas30d++;
          touch(item, m.creadoEn);
        }
      } else {
        totalHoja++;
      }
      if (m.modificadoPor) touch(ensure(m.modificadoPor), m.modificadoEn);
    }
    for (const h of this.state.historial || []) {
      const item = ensure(h.usuario);
      if (!item) continue;
      if (h.accion === 'ficha' || h.accion === 'estado') item.ediciones++;
      else if (h.accion === 'archivo') item.archivos++;
      touch(item, h.fecha);
    }
    const usuarios = [...map.values()].sort((a, b) =>
      (b.altas + b.ediciones + b.archivos) - (a.altas + a.ediciones + a.archivos) ||
      a.usuario.localeCompare(b.usuario, 'es')
    );
    return {
      totales: { total: this.state.libros.length, web: totalWeb, hoja: totalHoja },
      usuarios
    };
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
    const esBasura = (n) => /^~\$|^thumbs\.db$|^desktop\.ini$|^\.ds_store$|plantilla/i.test(String(n || ''));
    const sinAsignar = this.files.filter(f => !usados.has(f.name) && !esBasura(f.name)).map(f => ({ texto: f.name, archivo: f.name, detalle: 'No está asociado a ninguna ficha' }));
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
    const datosBytes = dirBytes(this.dataDir);
    const mediaBytes = dirBytes(path.join(this.dataDir, 'media'));
    const cacheBytes = dirBytes(path.join(this.dataDir, 'cache'));
    let libreDisco = 0;
    try {
      const sfs = fs.statfsSync(this.dataDir);
      libreDisco = Number(sfs.bavail || 0) * Number(sfs.bsize || 0);
    } catch { /* statfsSync optional */ }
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
        datos: datosBytes,
        media: mediaBytes,
        cache: cacheBytes,
        total: datosBytes + mediaBytes + cacheBytes,
        cacheLimite: this.cacheMaxBytes,
        limite: this.diskLimitBytes,
        libreDisco
      }
    };
  }
  pruneCache(cacheDir) {
    let entries;
    try { entries = fs.readdirSync(cacheDir); } catch { return; }
    let totalBytes = 0;
    const stats = [];
    for (const n of entries) {
      const p = path.join(cacheDir, n);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        totalBytes += st.size;
        stats.push({ p, size: st.size, t: st.mtimeMs });
      } catch { /* ignore */ }
    }
    if (stats.length <= 8000 && totalBytes <= this.cacheMaxBytes) return;
    stats.sort((a, b) => a.t - b.t);
    const targetBytes = Math.floor(this.cacheMaxBytes * 0.8);
    const targetCount = 7500;
    let remaining = stats.length;
    for (const item of stats) {
      if (remaining <= targetCount && totalBytes <= targetBytes) break;
      try {
        fs.unlinkSync(item.p);
        totalBytes -= item.size;
        remaining--;
      } catch { /* ignore */ }
    }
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
    if (fs.existsSync(cacheFile)) {
      try {
        const st = fs.statSync(cacheFile);
        if (Date.now() - st.mtimeMs > 3600000) { const now = new Date(); fs.utimesSync(cacheFile, now, now); }
      } catch { /* ignore */ }
      return fs.readFileSync(cacheFile);
    }
    let buffer = await this.provider.download(file);
    if (buffer.length > 30 * 1024 * 1024) throw error('El archivo supera 30 MB.');
    if (thumbnail) buffer = await require('sharp')(buffer, { limitInputPixels: 40000000 }).rotate().resize({ width: 320, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
    fs.writeFileSync(cacheFile, buffer);
    // Bound generated caches by both file count and total disk bytes (originals remain at the provider).
    this.pruneCache(cacheDir);
    return buffer;
  }
}
module.exports = { Catalogo };
