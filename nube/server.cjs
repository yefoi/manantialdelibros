'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { createProvider } = require('./proveedores.cjs');
const { Catalogo } = require('./catalogo.cjs');
const { error, writeExcel, safeName, readJson, atomic } = require('./modelo.cjs');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
function parseGoogleId(raw, kind) {
  const s = String(raw || '').trim();
  if (!s) throw error(kind === 'sheet' ? 'Indica el enlace o ID de la hoja de Google Sheets.' : 'Indica el enlace o ID de la carpeta de Google Drive.');
  const re = kind === 'sheet' ? /\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,120})/ : /\/folders\/([a-zA-Z0-9_-]{10,120})|[?&]id=([a-zA-Z0-9_-]{10,120})/;
  const m = s.match(re);
  const id = m ? (m[1] || m[2]) : s;
  if (!/^[a-zA-Z0-9_-]{10,120}$/.test(id)) throw error(kind === 'sheet' ? 'El enlace o ID de Google Sheets no parece válido.' : 'El enlace o ID de la carpeta de Google Drive no parece válido.');
  return id;
}
function parseMsId(raw, label) {
  const s = String(raw || '').trim();
  if (!/^[a-zA-Z0-9_!.-]{4,200}$/.test(s)) throw error('El campo «' + label + '» no parece un ID válido.');
  return s;
}
function sourceKey(e) {
  return [e.CLOUD_PROVIDER || 'independiente', e.MS_DRIVE_ID || '', e.MS_EXCEL_ID || '', e.MS_FOLDER_ID || '', e.GOOGLE_SHEET_ID || '', e.GOOGLE_FOLDER_ID || ''].join(':');
}
function createApp(env = process.env, deps = {}) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) throw error('Configura ADMIN_PASSWORD con al menos 12 caracteres.');
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw error('Configura SESSION_SECRET con al menos 32 caracteres aleatorios.');
  const publicUrl = new URL(env.PUBLIC_URL || 'http://localhost:8080');
  if (env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') throw error('PUBLIC_URL debe empezar por https:// en producción.');
  const dataDir = path.resolve(env.DATA_DIR || '.nube-datos'); fs.mkdirSync(dataDir, { recursive: true });
  const effectiveEnv = { ...env };
  const providerKey = effectiveEnv.CLOUD_PROVIDER || 'independiente';
  const origenFile = path.join(dataDir, 'origen.json');
  const savedOrigen = readJson(origenFile, null);
  if (savedOrigen && savedOrigen.tipo === providerKey) {
    if (providerKey === 'google') {
      if (savedOrigen.sheetId) effectiveEnv.GOOGLE_SHEET_ID = savedOrigen.sheetId;
      if (savedOrigen.folderId) effectiveEnv.GOOGLE_FOLDER_ID = savedOrigen.folderId;
      if (savedOrigen.sheetName) effectiveEnv.GOOGLE_SHEET_NAME = savedOrigen.sheetName;
    } else if (providerKey === 'microsoft') {
      if (savedOrigen.driveId) effectiveEnv.MS_DRIVE_ID = savedOrigen.driveId;
      if (savedOrigen.excelId) effectiveEnv.MS_EXCEL_ID = savedOrigen.excelId;
      if (savedOrigen.folderId) effectiveEnv.MS_FOLDER_ID = savedOrigen.folderId;
      if (savedOrigen.sheetName) effectiveEnv.MS_SHEET_NAME = savedOrigen.sheetName;
    }
  }
  const makeProvider = deps.createProvider || createProvider;
  const provider = deps.provider || makeProvider(effectiveEnv, dataDir);
  const source = sourceKey(effectiveEnv);
  const sseClients = new Set();
  const startedAt = new Date().toISOString();
  function broadcast(version) {
    const payload = 'data: ' + JSON.stringify({ version }) + '\n\n';
    for (const res of sseClients) { try { res.write(payload); } catch { sseClients.delete(res); } }
  }
  const catalog = new Catalogo(provider, dataDir, source, {
    onChange: broadcast,
    cacheMaxMb: env.CACHE_MAX_MB || (env.LOW_MEMORY === 'true' ? 250 : 400),
    diskLimitMb: env.DISK_LIMIT_MB || 0
  });
  function currentOrigen() {
    if (providerKey === 'google') {
      const sheetId = effectiveEnv.GOOGLE_SHEET_ID || '';
      const folderId = effectiveEnv.GOOGLE_FOLDER_ID || '';
      return {
        tipo: 'google', proveedor: catalog.provider.name, editable: true,
        sheetId, folderId, sheetName: effectiveEnv.GOOGLE_SHEET_NAME || 'Catalogo',
        sheetUrl: sheetId ? 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(sheetId) + '/edit' : '',
        folderUrl: folderId ? 'https://drive.google.com/drive/folders/' + encodeURIComponent(folderId) : ''
      };
    }
    if (providerKey === 'microsoft') {
      return {
        tipo: 'microsoft', proveedor: catalog.provider.name, editable: true,
        driveId: effectiveEnv.MS_DRIVE_ID || '', excelId: effectiveEnv.MS_EXCEL_ID || '',
        folderId: effectiveEnv.MS_FOLDER_ID || '', sheetName: effectiveEnv.MS_SHEET_NAME || 'Catalogo'
      };
    }
    return { tipo: 'independiente', proveedor: catalog.provider.name, editable: false };
  }
  const passwordSalt = crypto.randomBytes(16), passwordHash = crypto.scryptSync(env.ADMIN_PASSWORD, passwordSalt, 64);
  const username = env.ADMIN_USER || 'biblioteca'; const attempts = new Map();
  const sessionFile = path.join(dataDir, 'sesiones.json');
  let sessionEpoch = readJson(sessionFile, { epoch: crypto.randomBytes(16).toString('hex') }).epoch;
  atomic(sessionFile, { epoch: sessionEpoch });
  const usersFile = path.join(dataDir, 'usuarios.json');
  const usersState = readJson(usersFile, { usuarios: [] });
  if (!Array.isArray(usersState.usuarios)) usersState.usuarios = [];
  function saveUsers() { atomic(usersFile, usersState); }
  function cleanUsername(raw) {
    const u = String(raw || '').trim();
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(u)) throw error('El usuario debe tener entre 2 y 40 caracteres (letras, números, punto, guion o guion bajo).');
    return u;
  }
  function hashPass(clave, saltHex) {
    const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(clave || '').slice(0, 1000), salt, 64);
    return { salt: salt.toString('hex'), hash: hash.toString('hex') };
  }
  function findUser(u) {
    const low = String(u || '').trim().toLowerCase();
    return usersState.usuarios.find(x => x.usuario.toLowerCase() === low) || null;
  }
  function publicUsers() {
    return [
      { usuario: username, nombre: 'Administrador principal', rol: 'admin', principal: true },
      ...usersState.usuarios.map(u => ({ usuario: u.usuario, nombre: u.nombre || '', rol: u.rol || 'socio', creado: u.creado || '', principal: false }))
    ];
  }
  function sign(data) { return crypto.createHmac('sha256', env.SESSION_SECRET).update(data).digest('base64url'); }
  function tokenFor(user, rol, epoch) { const s = Buffer.from(JSON.stringify({ user, rol, exp: Date.now() + 12 * 3600000, epoch })).toString('base64url'); return s + '.' + sign(s); }
  function getSession(req) {
    try {
      const cookie = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('manantial='))?.slice(10);
      if (!cookie) return null; const [s, mac] = cookie.split('.'), expected = sign(s);
      if (!mac || Buffer.byteLength(mac) !== Buffer.byteLength(expected) || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
      const payload = JSON.parse(Buffer.from(s, 'base64url'));
      if (!(payload.exp > Date.now())) return null;
      if (payload.user === username && payload.epoch === sessionEpoch) return { usuario: username, nombre: 'Administrador principal', rol: 'admin', principal: true };
      const u = findUser(payload.user);
      if (u && u.usuario === payload.user && u.epoch === payload.epoch) return { usuario: u.usuario, nombre: u.nombre || '', rol: u.rol || 'socio', principal: false };
      return null;
    } catch { return null; }
  }
  function cookie(value, age) { return 'manantial=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + (publicUrl.protocol === 'https:' ? '; Secure' : ''); }
  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'", ...headers });
    res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  }
  async function body(req, limit = 32 * 1024 * 1024) {
    let size = 0; const chunks = [];
    for await (const part of req) { size += part.length; if (size > limit) throw error('La subida supera el tamaño permitido (32 MB por envío).', 413); chunks.push(part); }
    return Buffer.concat(chunks);
  }
  async function json(req) {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw error('Se esperaba JSON.', 415);
    try { return JSON.parse((await body(req, 128 * 1024)).toString('utf8')); } catch (e) { if (e.status) throw e; throw error('JSON no válido.'); }
  }
  async function multipart(req) { try { return await new Response(await body(req), { headers: { 'Content-Type': req.headers['content-type'] || '' } }).formData(); } catch (e) { if (e.status) throw e; throw error('La subida no es válida.'); } }
  const booksCache = new Map();
  let booksCacheVersion = '';
  function booksPayload(includeMeta, wantsGzip) {
    const gen = String(catalog.state.generado || '');
    if (gen !== booksCacheVersion) {
      booksCache.clear();
      booksCacheVersion = gen;
    }
    const key = includeMeta ? '1' : '0';
    let entry = booksCache.get(key);
    if (!entry) {
      const raw = Buffer.from(JSON.stringify({ libros: catalog.publicBooks({ includeMeta }), generado: catalog.state.generado }), 'utf8');
      entry = { raw, gzip: zlib.gzipSync(raw, { level: 5 }) };
      booksCache.set(key, entry);
    }
    return wantsGzip ? { body: entry.gzip, headers: { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } } : { body: entry.raw, headers: { Vary: 'Accept-Encoding' } };
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, publicUrl), route = decodeURIComponent(url.pathname), method = req.method;
      const session = getSession(req);
      const isLogged = !!session;
      const isAdmin = session?.rol === 'admin';
      const actor = session ? session.usuario : '';
      if (method === 'GET' && route === '/healthz') return send(res, 200, { ok: true });
      if (method === 'GET' && route === '/readyz') return send(res, !catalog.provider.listBooks || catalog.lastSync || catalog.state.libros.length ? 200 : 503, { listo: !!(!catalog.provider.listBooks || catalog.lastSync || catalog.state.libros.length) });
      if (method === 'GET' && route === '/api/estado') return send(res, 200, { logueado: isLogged, usuario: actor, nombre: session?.nombre || '', rol: session?.rol || '', esAdmin: isAdmin, principal: !!session?.principal, proveedor: catalog.provider.name, independiente: !catalog.provider.listBooks, version: catalog.state.generado, actualizando: catalog.busy, desactualizado: !!catalog.lastError, error: isLogged ? catalog.lastError : catalog.lastError ? 'No se ha podido actualizar el catálogo. Se muestra la última copia disponible.' : '', ultimaSincronizacion: catalog.lastSync });
      if (method === 'GET' && route === '/api/libros') {
        const wantsGzip = /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
        const p = booksPayload(isLogged, wantsGzip);
        return send(res, 200, p.body, p.headers);
      }
      if (method === 'GET' && route === '/api/eventos') {
        if (sseClients.size >= 200) throw error('Demasiadas conexiones en vivo abiertas.', 503);
        if (req.socket) req.socket.setTimeout(0);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write('data: ' + JSON.stringify({ version: catalog.state.generado }) + '\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (method === 'GET' && route.startsWith('/media/')) {
        const parts = route.slice(7).split('/'); const thumb = parts[0] === 'thumb'; const name = parts.slice(1).join('/');
        if (!['img', 'thumb', 'doc'].includes(parts[0])) throw error('Archivo no encontrado.', 404);
        const buffer = await catalog.media(name, thumb);
        return send(res, 200, buffer, { 'Content-Type': thumb ? 'image/jpeg' : MIME[path.extname(name).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=60', ...(parts[0] === 'doc' ? { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name), 'Content-Security-Policy': 'sandbox' } : {}) });
      }
      if (!['GET', 'HEAD'].includes(method)) {
        if (req.headers.origin && req.headers.origin !== publicUrl.origin) throw error('Origen de la petición no permitido.', 403);
        if (route !== '/api/login' && !isLogged) throw error('Entra como socio para realizar cambios.', 401);
      }
      if (method === 'POST' && route === '/api/login') {
        // Use socket IP by default. Only trust a proxy header after explicitly enabling it.
        const ip = env.TRUST_PROXY === 'true' ? (req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim() : req.socket.remoteAddress;
        const previous = attempts.get(ip); const attempt = previous && previous.until > Date.now() ? previous : { count: 0, until: Date.now() + 15 * 60000 };
        if (attempt.count >= 10 || (!previous && attempts.size >= 10000)) throw error('Demasiados intentos. Espera 15 minutos.', 429);
        const values = await json(req); attempt.count++; attempts.set(ip, attempt);
        if (attempts.size > 10000) for (const [k, v] of attempts) if (v.until < Date.now()) attempts.delete(k);
        const inputUser = String(values.usuario || '').trim();
        const inputPass = String(values.clave || '').slice(0, 1000);
        if (inputUser.toLowerCase() === username.toLowerCase()) {
          const hash = crypto.scryptSync(inputPass, passwordSalt, 64);
          if (!crypto.timingSafeEqual(hash, passwordHash)) throw error('Usuario o contraseña incorrectos.', 401);
          attempts.delete(ip); return send(res, 200, { ok: true, usuario: username, rol: 'admin' }, { 'Set-Cookie': cookie(tokenFor(username, 'admin', sessionEpoch), 12 * 3600) });
        }
        const u = findUser(inputUser);
        if (u) {
          const computed = Buffer.from(hashPass(inputPass, u.salt).hash, 'hex');
          const stored = Buffer.from(u.hash, 'hex');
          if (computed.length === stored.length && crypto.timingSafeEqual(computed, stored)) {
            attempts.delete(ip); return send(res, 200, { ok: true, usuario: u.usuario, rol: u.rol || 'socio' }, { 'Set-Cookie': cookie(tokenFor(u.usuario, u.rol || 'socio', u.epoch), 12 * 3600) });
          }
        } else {
          // Constant-work fallback so timing does not distinguish unknown usernames.
          crypto.scryptSync(inputPass, passwordSalt, 64);
        }
        throw error('Usuario o contraseña incorrectos.', 401);
      }
      if (method === 'POST' && route === '/api/logout') {
        if (session?.principal) { sessionEpoch = crypto.randomBytes(16).toString('hex'); atomic(sessionFile, { epoch: sessionEpoch }); }
        else if (session) { const u = findUser(session.usuario); if (u) { u.epoch = crypto.randomBytes(16).toString('hex'); saveUsers(); } }
        return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
      }
      if (route.startsWith('/api/')) {
        if (!isLogged) throw error('Entra como socio.', 401);
        if (method === 'POST' && route === '/api/mi-clave') {
          if (session.principal) throw error('La contraseña del administrador principal se cambia en la configuración del servidor (.env).');
          const input = await json(req);
          const u = findUser(session.usuario);
          if (!u) throw error('Usuario no encontrado.', 404);
          const actual = Buffer.from(hashPass(String(input.actual || '').slice(0, 1000), u.salt).hash, 'hex');
          const stored = Buffer.from(u.hash, 'hex');
          if (actual.length !== stored.length || !crypto.timingSafeEqual(actual, stored)) throw error('La contraseña actual no es correcta.', 401);
          const nueva = String(input.nueva || '');
          if (nueva.length < 8) throw error('La nueva contraseña debe tener al menos 8 caracteres.');
          const h = hashPass(nueva);
          u.salt = h.salt; u.hash = h.hash; u.epoch = crypto.randomBytes(16).toString('hex');
          saveUsers();
          return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(tokenFor(u.usuario, u.rol || 'socio', u.epoch), 12 * 3600) });
        }
        if (method === 'GET' && route === '/api/usuarios') {
          if (!isAdmin) throw error('Solo el administrador puede gestionar usuarios.', 403);
          return send(res, 200, { usuarios: publicUsers() });
        }
        if (method === 'GET' && route === '/api/actividad') {
          if (!isAdmin) throw error('Solo el administrador puede ver el seguimiento de actividad.', 403);
          return send(res, 200, catalog.actividad(publicUsers()));
        }
        if (method === 'POST' && route === '/api/usuarios') {
          if (!isAdmin) throw error('Solo el administrador puede crear socios.', 403);
          const input = await json(req);
          const uName = cleanUsername(input.usuario);
          if (uName.toLowerCase() === username.toLowerCase() || findUser(uName)) throw error('Ya existe un usuario con ese nombre.', 409);
          const clave = String(input.clave || '');
          if (clave.length < 8) throw error('La contraseña del socio debe tener al menos 8 caracteres.');
          const nombre = String(input.nombre || '').trim().slice(0, 80);
          const h = hashPass(clave);
          usersState.usuarios.push({ usuario: uName, nombre, rol: 'socio', salt: h.salt, hash: h.hash, epoch: crypto.randomBytes(16).toString('hex'), creado: new Date().toISOString() });
          saveUsers();
          return send(res, 201, { usuarios: publicUsers() });
        }
        const userMatch = route.match(/^\/api\/usuarios\/([a-zA-Z0-9._-]{2,40})$/);
        if (userMatch && method === 'PATCH') {
          if (!isAdmin) throw error('Solo el administrador puede editar socios.', 403);
          const u = findUser(userMatch[1]);
          if (!u) throw error('Socio no encontrado.', 404);
          const input = await json(req);
          if (Object.hasOwn(input, 'nombre')) u.nombre = String(input.nombre || '').trim().slice(0, 80);
          if (input.clave !== undefined && String(input.clave) !== '') {
            const clave = String(input.clave);
            if (clave.length < 8) throw error('La contraseña debe tener al menos 8 caracteres.');
            const h = hashPass(clave);
            u.salt = h.salt; u.hash = h.hash; u.epoch = crypto.randomBytes(16).toString('hex');
          }
          saveUsers();
          return send(res, 200, { usuarios: publicUsers() });
        }
        if (userMatch && method === 'DELETE') {
          if (!isAdmin) throw error('Solo el administrador puede eliminar socios.', 403);
          if (userMatch[1].toLowerCase() === username.toLowerCase()) throw error('No se puede eliminar la cuenta del administrador principal.');
          const idx = usersState.usuarios.findIndex(x => x.usuario.toLowerCase() === userMatch[1].toLowerCase());
          if (idx < 0) throw error('Socio no encontrado.', 404);
          usersState.usuarios.splice(idx, 1);
          saveUsers();
          return send(res, 200, { usuarios: publicUsers() });
        }
        if (method === 'POST' && route === '/api/sync') { await catalog.sync(); return send(res, 200, { ok: true }); }
        if (method === 'POST' && route === '/api/emparejar') { return send(res, 200, { ok: true, ...(await catalog.linkPending({ continuar: url.searchParams.get('continuar') === '1' })) }); }
        if (method === 'GET' && route === '/api/origen') {
          const orig = currentOrigen();
          return send(res, 200, { ...orig, editable: Boolean(isAdmin && orig.editable) });
        }
        if (method === 'POST' && route === '/api/origen') {
          if (!isAdmin) throw error('Solo el administrador puede cambiar los enlaces de la nube.', 403);
          if (!['google', 'microsoft'].includes(providerKey)) throw error('El modo independiente no usa enlaces externos.');
          const input = await json(req);
          const candidateEnv = { ...effectiveEnv };
          let saved;
          if (providerKey === 'google') {
            const sheetId = parseGoogleId(input.sheetId, 'sheet');
            const folderId = parseGoogleId(input.folderId, 'folder');
            const sheetName = String(input.sheetName || 'Catalogo').trim().slice(0, 100) || 'Catalogo';
            candidateEnv.GOOGLE_SHEET_ID = sheetId;
            candidateEnv.GOOGLE_FOLDER_ID = folderId;
            candidateEnv.GOOGLE_SHEET_NAME = sheetName;
            saved = { tipo: 'google', sheetId, folderId, sheetName };
          } else {
            const driveId = parseMsId(input.driveId, 'ID de unidad (Drive)');
            const excelId = parseMsId(input.excelId, 'ID del Excel');
            const folderId = parseMsId(input.folderId, 'ID de la carpeta');
            const sheetName = String(input.sheetName || 'Catalogo').trim().slice(0, 100) || 'Catalogo';
            candidateEnv.MS_DRIVE_ID = driveId;
            candidateEnv.MS_EXCEL_ID = excelId;
            candidateEnv.MS_FOLDER_ID = folderId;
            candidateEnv.MS_SHEET_NAME = sheetName;
            saved = { tipo: 'microsoft', driveId, excelId, folderId, sheetName };
          }
          const nextProvider = makeProvider(candidateEnv, dataDir);
          const result = await catalog.switchProvider(nextProvider, sourceKey(candidateEnv));
          if (providerKey === 'google' && nextProvider.sheet) {
            candidateEnv.GOOGLE_SHEET_NAME = nextProvider.sheet;
            saved.sheetName = nextProvider.sheet;
          }
          Object.assign(effectiveEnv, candidateEnv);
          atomic(origenFile, saved);
          return send(res, 200, { ok: true, ...result, origen: { ...currentOrigen(), editable: true } });
        }
        if (method === 'GET' && route === '/api/novedades') return send(res, 200, catalog.novedades());
        if (method === 'GET' && route === '/api/diagnostico') return send(res, 200, catalog.diagnostico());
        if (method === 'GET' && route === '/api/salud') return send(res, 200, catalog.salud(startedAt));
        if (method === 'GET' && route === '/api/historial') return send(res, 200, { cambios: catalog.state.historial });
        if (method === 'POST' && route === '/api/historial/deshacer') { const input = await json(req); return send(res, 200, { libro: await catalog.undo(input.id, actor, { isAdmin }) }); }
        if (method === 'GET' && route === '/api/exportar.xlsx') return send(res, 200, await writeExcel(catalog.state.libros), { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="manantial-nube.xlsx"' });
        if (method === 'GET' && route === '/api/copia.json') return send(res, 200, Buffer.from(JSON.stringify(catalog.state, null, 2)), { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="catalogo-nube-copia.json"' });
        if (method === 'POST' && route === '/api/importar') { const form = await multipart(req); const file = form.get('archivo'); if (!file || typeof file.arrayBuffer !== 'function') throw error('Selecciona un Excel .xlsx.'); return send(res, 200, { total: await catalog.import(Buffer.from(await file.arrayBuffer()), actor) }); }
        if (method === 'POST' && route === '/api/archivos') { const form = await multipart(req); const files = form.getAll('archivos'); if (!files.length || files.length > 100) throw error('Selecciona entre 1 y 100 archivos por envío.'); const items = []; for (const f of files) { if (!f.name || !safeName(f.name)) throw error('Archivo no válido.'); items.push({ name: f.name, buffer: Buffer.from(await f.arrayBuffer()) }); } return send(res, 200, await catalog.bulk(items, actor)); }
        if (method === 'POST' && route === '/api/libros') return send(res, 201, { libro: await catalog.add(await json(req), actor) });
        const match = route.match(/^\/api\/libros\/([a-zA-Z0-9_-]{1,80})(\/media|\/asignar)?$/);
        if (match && method === 'PATCH' && !match[2]) return send(res, 200, { libro: await catalog.patch(match[1], await json(req), req.headers['if-match'], actor) });
        if (match && method === 'DELETE' && !match[2]) {
          if (!isAdmin) throw error('Solo el administrador puede eliminar libros.', 403);
          return send(res, 200, { ok: true, ...(await catalog.removeBook(match[1], req.headers['if-match'], actor)) });
        }
        if (match && method === 'POST' && match[2] === '/media') {
          const form = await multipart(req), file = form.get('archivo');
          if (!file?.name || typeof file.arrayBuffer !== 'function') throw error('Selecciona un archivo.');
          return send(res, 200, { libro: await catalog.upload(match[1], form.get('tipo'), Buffer.from(await file.arrayBuffer()), path.extname(file.name).toLowerCase(), req.headers['if-match'], actor) });
        }
        if (match && method === 'POST' && match[2] === '/asignar') {
          const input = await json(req);
          return send(res, 200, { libro: await catalog.assignMedia(match[1], input.archivo, input.tipo, req.headers['if-match'], actor) });
        }
        if (match && method === 'DELETE' && match[2] === '/media') {
          const archivo = url.searchParams.get('archivo') || '';
          return send(res, 200, { libro: await catalog.removeMedia(match[1], archivo, req.headers['if-match'], actor) });
        }
        throw error('Ruta no encontrada.', 404);
      }
      if (!['GET', 'HEAD'].includes(method)) throw error('Método no admitido.', 405);
      const root = route.startsWith('/assets/') ? path.resolve(__dirname, '../web') : path.resolve(__dirname, 'web');
      const rel = route.startsWith('/assets/') ? route.slice(8) : route === '/' ? 'index.html' : route.slice(1);
      const file = path.resolve(root, rel); const relative = path.relative(root, file);
      if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw error('Archivo no encontrado.', 404);
      return send(res, 200, method === 'HEAD' ? Buffer.alloc(0) : fs.readFileSync(file), { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    } catch (e) { if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'No se ha podido completar la operación. Revisa la configuración y la conexión del proveedor.' }); else res.end(); }
  });
  server.requestTimeout = 60000; server.headersTimeout = 15000;
  let timer, pingTimer;
  if (env.LOW_MEMORY === 'true') { try { const sharp = require('sharp'); sharp.cache(false); sharp.concurrency(1); } catch {} }
  const port = env.PORT ? Number(env.PORT) : 8080;
  async function start() {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, env.HOST || env.IP || '0.0.0.0', resolve); });
    await catalog.sync().catch(() => {});
    const seconds = Math.max(30, Number(env.SYNC_SECONDS) || 60);
    timer = setInterval(() => { if (!catalog.busy) catalog.sync().catch(() => {}); }, seconds * 1000); timer.unref();
    pingTimer = setInterval(() => { for (const res of sseClients) { try { res.write(': ping\n\n'); } catch { sseClients.delete(res); } } }, 25000); pingTimer.unref();
    return server.address();
  }
  async function close() {
    clearInterval(timer); clearInterval(pingTimer);
    for (const res of sseClients) { try { res.end(); } catch {} }
    sseClients.clear();
    await catalog.queue;
    await new Promise(resolve => server.close(resolve));
  }
  return { server, catalog, start, close };
}
if (require.main === module) {
  try {
    const app = createApp(); app.start().then(address => console.log('Manantial de Libros nube en puerto ' + address.port)).catch(e => { console.error(e.message); process.exitCode = 1; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.close().then(() => process.exit(0)));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = { createApp };
