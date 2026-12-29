/* =====================================================================
   Manantial de Libros · aplicación del catálogo (versión nube completa)
   ===================================================================== */
(function () {
  'use strict';

  const $ = (sel, raiz) => (raiz || document).querySelector(sel);
  const $$ = (sel, raiz) => Array.from((raiz || document).querySelectorAll(sel));
  const LOTE = 60;

  const leerPref = (k, def) => { try { return localStorage.getItem(k) || def; } catch { return def; } };
  const guardarPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* modo privado */ } };

  // Adornos de temporada en los logos:
  // - Diciembre (hasta 31 dic inclusive): gorro de Navidad
  // - Del 1 al 4 de enero: chistera de Año Nuevo + "¡Feliz 2027!"
  // - 5 y 6 de enero (Reyes): corona de los Reyes Magos + "¡Felices Reyes!"
  // (Previsualizable con ?fiesta=navidad, ?fiesta=2027 o ?fiesta=reyes)
  (function aplicarAdornoTemporada() {
    const hoy = new Date();
    const m = hoy.getMonth();
    const d = hoy.getDate();
    let modo = '';
    try { modo = (new URLSearchParams(location.search).get('fiesta') || '').toLowerCase(); } catch { /* noop */ }
    const esNavidad = modo === 'navidad' || (!modo && m === 11);
    const esAnioNuevo = modo === '2027' || modo === 'nuevo' || (!modo && m === 0 && d >= 1 && d <= 4);
    const esReyes = modo === 'reyes' || (!modo && m === 0 && (d === 5 || d === 6));
    document.documentElement.classList.toggle('navidad', esNavidad);
    document.documentElement.classList.toggle('anio-nuevo', esAnioNuevo);
    document.documentElement.classList.toggle('reyes', esReyes);
    const saludo = $('#saludoFiesta');
    if (saludo) {
      if (esReyes) {
        saludo.textContent = '✦ ¡Felices Reyes! ✦';
        saludo.hidden = false;
      } else if (esAnioNuevo) {
        const anio = modo === '2027' ? 2027 : hoy.getFullYear();
        saludo.textContent = '✦ ¡Feliz ' + anio + '! ✦';
        saludo.hidden = false;
      } else {
        saludo.hidden = true;
      }
    }
  })();

  const estado = {
    libros: [],
    ultimaLista: [],
    sesion: { logueado: false, usuario: '', proveedor: '', independiente: true, ultimaSincronizacion: '', error: '' },
    filtros: { texto: '', estado: '', signatura: '', editorial: '', orden: 'titulo', soloPortada: true, sinPortada: false },
    vista: leerPref('manantial-vista', 'rejilla') === 'lista' ? 'lista' : 'rejilla',
    tema: leerPref('manantial-tema', 'claro') === 'oscuro' ? 'oscuro' : 'claro',
    tabAjustes: 'catalogo',
    visibles: LOTE,
    detalleId: null,
    imagenActiva: 0,
    version: '',
    actualizando: false,
    novedades: { altas: [], bajas: [], primeraVez: true },
    diagnostico: { avisos: [], totalArchivos: 0 },
    historial: { cambios: [] },
    historialPeriodo: '30d',
    historialSeriesOcultas: {},
    historialCubos: [],
    historialCuboActivo: -1
  };

  /* ------------------------------------------------------------ utilidades */
  const norm = (s) => String(s == null ? '' : s)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  const escap = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const sinArticulo = (t) => String(t || '').replace(/^(el|la|los|las|un|una|unos|unas)\s+/i, '');
  const claveTitulo = (t) => norm(sinArticulo(t));
  const tieneEstanteria = (l) => l && l.estanteria !== '' && l.estanteria != null;

  // Para ordenar por estantería: "0", "1"… y los que no tienen, al final
  const claveEstante = (l) => tieneEstanteria(l)
    ? String(l.estanteria).padStart(4, '0') + '·' + String(l.balda || '')
    : 'zzzz';

  const urlMedia = (tipo, nombre) => '/media/' + tipo + '/' + encodeURIComponent(nombre) +
    (estado.version ? '?v=' + encodeURIComponent(estado.version) : '');
  const img = (nombre) => urlMedia('thumb', nombre === undefined ? '' : nombre);

  const ETIQUETA_ESTADO = { Disponible: 'Disponible', Prestado: 'Prestado', Donado: 'Donado', '': 'Sin estado' };
  const CATEGORIAS_OFICIALES = ['Novela', 'Relato', 'Teatro', 'Poesía', 'No Ficción', 'Ensayo', 'Autoayuda', 'Biografía', 'Otros'];

  function opcionesCategoriaSelect(valorActual) {
    const raw = String(valorActual || '').trim();
    const canon = CATEGORIAS_OFICIALES.find((c) => norm(c) === norm(raw)) || '';
    const elegido = canon || raw;
    const lista = CATEGORIAS_OFICIALES.slice();
    if (raw && !canon) lista.push(raw);
    return '<option value="">Sin categoría</option>' + lista.map((c) =>
      '<option value="' + escap(c) + '"' + (c === elegido ? ' selected' : '') + '>' + escap(c) + '</option>'
    ).join('');
  }

  const hoyISO = () => {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };

  // "Estantería 7 · 5b" (la balda 0 significa "sin balda concreta"; estantería 0 es real)
  const ubicacion = (l) => tieneEstanteria(l)
    ? 'Estantería ' + l.estanteria + (l.balda && l.balda !== '0' ? ' · ' + l.balda : '')
    : '';

  function toast(texto, esError) {
    const caja = $('#avisos');
    const el = document.createElement('div');
    el.className = 'toast' + (esError ? ' toast-error' : '');
    el.textContent = texto;
    caja.appendChild(el);
    setTimeout(() => el.classList.add('toast-salir'), esError ? 4500 : 2800);
    setTimeout(() => el.remove(), esError ? 4900 : 3200);
  }

  async function api(ruta, opciones) {
    const res = await fetch(ruta, Object.assign({ headers: {} }, opciones));
    let datos = null;
    try { datos = await res.json(); } catch (e) { /* sin cuerpo */ }
    if (!res.ok) throw new Error((datos && datos.error) || ('Error ' + res.status));
    return datos;
  }

  /* ------------------------------------------------------------ tema y modales */
  function aplicarTema(tema) {
    estado.tema = tema === 'oscuro' ? 'oscuro' : 'claro';
    document.documentElement.dataset.tema = estado.tema;
    guardarPref('manantial-tema', estado.tema);
    const btn = $('#btnTema');
    if (btn) btn.setAttribute('aria-label', estado.tema === 'oscuro' ? 'Activar modo claro' : 'Activar modo oscuro');
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', estado.tema === 'oscuro' ? '#121A22' : '#4C6E87');
  }

  let modalResolver = null;
  let modalModo = 'confirm';
  let modalMinimo = 0;

  function cerrarModal(valor) {
    const dlg = $('#panelModal');
    const res = modalResolver;
    modalResolver = null;
    if (dlg.open) dlg.close();
    if (res) res(valor);
  }

  function confirmarModal({ titulo = 'Confirmar', mensaje = '', textoAceptar = 'Confirmar', peligro = false, soloAviso = false }) {
    return new Promise((resolve) => {
      modalResolver = resolve;
      modalModo = 'confirm';
      modalMinimo = 0;
      $('#modalTitulo').textContent = titulo;
      $('#modalMensaje').textContent = mensaje;
      $('#modalCampoCaja').hidden = true;
      $('#modalInput').required = false;
      $('#modalError').hidden = true;
      $('#btnModalCancelar').hidden = !!soloAviso;
      const btn = $('#btnModalAceptar');
      btn.textContent = textoAceptar;
      btn.className = 'boton ' + (peligro ? 'boton-peligro' : 'boton-principal');
      $('#panelModal').showModal();
      setTimeout(() => btn.focus(), 30);
    });
  }

  function pedirClaveModal({ titulo = 'Cambiar contraseña', mensaje = '', etiqueta = 'Nueva contraseña (mín. 8 caracteres)', minimo = 8 }) {
    return new Promise((resolve) => {
      modalResolver = resolve;
      modalModo = 'prompt';
      modalMinimo = minimo;
      $('#modalTitulo').textContent = titulo;
      $('#modalMensaje').textContent = mensaje;
      $('#modalCampoEtiqueta').textContent = etiqueta;
      $('#modalCampoCaja').hidden = false;
      $('#btnModalCancelar').hidden = false;
      const inp = $('#modalInput');
      inp.value = '';
      inp.type = 'password';
      inp.required = true;
      const btnVer = $('[data-ver-clave="modalInput"]');
      if (btnVer) {
        btnVer.textContent = 'Mostrar';
        btnVer.setAttribute('aria-pressed', 'false');
        btnVer.setAttribute('aria-label', 'Mostrar contraseña');
      }
      $('#modalError').hidden = true;
      const btn = $('#btnModalAceptar');
      btn.textContent = 'Guardar';
      btn.className = 'boton boton-principal';
      $('#panelModal').showModal();
      setTimeout(() => inp.focus(), 30);
    });
  }

  /* ------------------------------------------------------------ tarjeta */
  const CLASE_CUBIERTA = {
    novela: 'cubierta-cat-novela',
    poesia: 'cubierta-cat-poesia',
    teatro: 'cubierta-cat-teatro',
    ensayo: 'cubierta-cat-ensayo',
    biografia: 'cubierta-cat-biografia',
    relato: 'cubierta-cat-relato',
    autoayuda: 'cubierta-cat-autoayuda',
    'no ficcion': 'cubierta-cat-no-ficcion',
    otros: 'cubierta-cat-otros'
  };

  function cubiertaTipograficaHTML(l) {
    const cat = norm(l.signatura);
    const cls = CLASE_CUBIERTA[cat] || 'cubierta-cat-otros';
    return '<span class="tarjeta-sinPortada ' + cls + '">' +
      '<span class="cubierta-etiqueta">' + escap(l.signatura || 'Biblioteca') + '</span>' +
      '<span class="cubierta-titulo">' + escap(l.titulo) + '</span>' +
      '<span class="cubierta-autor">' + escap(l.autor || l.editorial || 'Manantial de Libros') + '</span>' +
    '</span>';
  }

  function pintarEsqueletos() {
    const rej = $('#rejilla');
    if (!rej || estado.libros.length) return;
    rej.classList.toggle('vista-lista', false);
    rej.innerHTML = Array.from({ length: 12 }, () =>
      '<div class="tarjeta-esqueleto" aria-hidden="true">' +
        '<div class="esq-bloque esq-portada"></div>' +
        '<div class="esq-bloque esq-linea"></div>' +
        '<div class="esq-bloque esq-linea-corta"></div>' +
      '</div>'
    ).join('');
  }

  function tarjetaHTML(l) {
    const portada = (l.portadas && l.portadas.length) ? l.portadas[0] : null;
    const claseInsignia = 'insignia insignia-' + (l.estado || 'vacia');
    const pie = [l.signatura, tieneEstanteria(l) ? ubicacion(l).replace('Estantería ', 'Est. ') : '', l.observaciones || '']
      .filter(Boolean).join(' · ');
    return `
      <button class="tarjeta" data-id="${escap(l.id)}" type="button">
        <span class="tarjeta-portada">
          ${portada
            ? `<img src="${img(portada)}" data-fallback="${urlMedia('img', portada)}" alt="Portada de ${escap(l.titulo)}" loading="lazy">`
            : cubiertaTipograficaHTML(l)}
          <span class="${claseInsignia}"><i></i>${escap(ETIQUETA_ESTADO[l.estado] || l.estado)}</span>
        </span>
        <span class="tarjeta-texto">
          <span class="tarjeta-titulo">${escap(l.titulo)}</span>
          ${l.autor ? `<span class="tarjeta-autor">${escap(l.autor)}</span>` : ''}
          ${pie ? `<span class="tarjeta-pie">${escap(pie)}</span>` : ''}
        </span>
        <span class="${claseInsignia} tarjeta-estado-lista"><i></i>${escap(ETIQUETA_ESTADO[l.estado] || l.estado)}</span>
      </button>`;
  }

  /* ------------------------------------------------------------ filtrado */
  const MESES_ES = { ene: '01', feb: '02', mar: '03', abr: '04', may: '05', jun: '06', jul: '07', ago: '08', ags: '08', sep: '09', sept: '09', oct: '10', '0ct': '10', nov: '11', dic: '12' };

  function fechaISO(raw) {
    const f = String(raw || '').trim();
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(f);
    if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(f);
    if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
    m = /^([a-z0-9]{3,4})[./-](\d{2}|\d{4})$/i.exec(f);
    if (m && MESES_ES[m[1].toLowerCase()]) {
      const y = m[2].length === 2 ? '20' + m[2] : m[2];
      return y + '-' + MESES_ES[m[1].toLowerCase()] + '-01';
    }
    return '';
  }

  function mapaRecientes() {
    const info = new Map();
    const limiteFuturo = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    let maxFecha = '';
    let ultimoConFecha = -1;
    const fechas = estado.libros.map((l, i) => {
      const f = fechaISO(l.fechaEntrada);
      const valida = f && f <= limiteFuturo ? f : '';
      if (valida) {
        ultimoConFecha = i;
        if (valida > maxFecha) maxFecha = valida;
      }
      return valida;
    });
    estado.libros.forEach((l, i) => {
      const fecha = fechas[i] || (i > ultimoConFecha ? maxFecha : '');
      info.set(l.id, { fecha, orden: i });
    });
    return info;
  }

  function filtra() {
    const f = estado.filtros;
    const texto = norm(f.texto);
    const palabras = texto ? texto.split(/\s+/) : [];
    const lista = estado.libros.filter((l) => {
      if (f.estado && (l.estado || '') !== f.estado) return false;
      if (f.signatura && (l.signatura || '') !== f.signatura) return false;
      if (f.editorial && (l.editorial || '') !== f.editorial) return false;
      if (f.soloPortada && !(l.portadas && l.portadas.length)) return false;
      if (f.sinPortada && (l.portadas && l.portadas.length)) return false;
      if (palabras.length) {
        const pajar = norm([l.titulo, l.autor, l.editorial, l.sinopsis, l.signatura, l.estanteria, l.balda, l.observaciones, l.genero].join(' '));
        for (const p of palabras) if (!pajar.includes(p)) return false;
      }
      return true;
    });

    const recMap = f.orden === 'recientes' ? mapaRecientes() : null;
    const cmp = {
      titulo: (a, b) => claveTitulo(a.titulo).localeCompare(claveTitulo(b.titulo), 'es'),
      autor: (a, b) => String(a.autor || 'zzz').localeCompare(String(b.autor || 'zzz'), 'es'),
      editorial: (a, b) => String(a.editorial || 'zzz').localeCompare(String(b.editorial || 'zzz'), 'es') ||
        claveTitulo(a.titulo).localeCompare(claveTitulo(b.titulo), 'es'),
      estanteria: (a, b) => claveEstante(a).localeCompare(claveEstante(b), 'es'),
      listado: () => 0,
      recientes: (a, b) => {
        const ia = recMap.get(a.id) || { fecha: '', orden: -1 };
        const ib = recMap.get(b.id) || { fecha: '', orden: -1 };
        return ib.fecha.localeCompare(ia.fecha) || (ib.orden - ia.orden);
      }
    }[f.orden];
    if (cmp) lista.sort(cmp);
    return lista;
  }

  function hayFiltrosActivos() {
    const f = estado.filtros;
    return Boolean(f.texto.trim() || f.estado || f.signatura || f.editorial || f.sinPortada);
  }

  function pintarChipsFiltros() {
    const caja = $('#chipsFiltros');
    if (!caja) return;
    const f = estado.filtros;
    const chips = [];
    if (f.texto.trim()) chips.push(['texto', 'Búsqueda: «' + f.texto.trim() + '»']);
    if (f.estado) chips.push(['estado', 'Estado: ' + f.estado]);
    if (f.signatura) chips.push(['signatura', 'Categoría: ' + f.signatura]);
    if (f.editorial) chips.push(['editorial', 'Editorial: ' + f.editorial]);
    if (f.soloPortada && chips.length) chips.push(['soloPortada', 'Solo con portada']);
    if (f.sinPortada) chips.push(['sinPortada', 'Sin portada']);
    caja.hidden = !chips.length;
    if (!chips.length) { caja.innerHTML = ''; return; }
    caja.innerHTML = chips.map(([k, txt]) =>
      '<button type="button" class="chip-filtro" data-quitar-filtro="' + k + '">' + escap(txt) + ' <span aria-hidden="true">×</span></button>'
    ).join('') + '<button type="button" class="chip-limpiar" data-limpiar-filtros="1">Limpiar todo</button>';
  }

  function limpiarFiltros() {
    estado.filtros.texto = '';
    estado.filtros.estado = '';
    estado.filtros.signatura = '';
    estado.filtros.editorial = '';
    estado.filtros.soloPortada = false;
    estado.filtros.sinPortada = false;
    $('#campoBuscar').value = '';
    $('#btnLimpiar').hidden = true;
    $$('.pildora').forEach((p) => p.classList.toggle('activa', p.dataset.estado === ''));
    $('#selSignatura').value = '';
    $('#selEditorial').value = '';
    $('#chkPortada').checked = false;
    $('#chkSinPortada').checked = false;
    pintar(true);
  }

  function aplicarVista(vista) {
    estado.vista = vista === 'lista' ? 'lista' : 'rejilla';
    guardarPref('manantial-vista', estado.vista);
    $('#rejilla').classList.toggle('vista-lista', estado.vista === 'lista');
    $('#btnVistaRejilla').classList.toggle('activa', estado.vista === 'rejilla');
    $('#btnVistaRejilla').setAttribute('aria-pressed', estado.vista === 'rejilla' ? 'true' : 'false');
    $('#btnVistaLista').classList.toggle('activa', estado.vista === 'lista');
    $('#btnVistaLista').setAttribute('aria-pressed', estado.vista === 'lista' ? 'true' : 'false');
  }

  function pintar(desdeCero) {
    if (desdeCero) estado.visibles = LOTE;
    const lista = filtra();
    estado.ultimaLista = lista;
    const trozo = lista.slice(0, estado.visibles);
    $('#rejilla').classList.toggle('vista-lista', estado.vista === 'lista');
    $('#rejilla').innerHTML = trozo.map(tarjetaHTML).join('');
    const vacio = $('#vacio');
    vacio.hidden = lista.length > 0;
    if (!lista.length) {
      vacio.textContent = estado.filtros.soloPortada
        ? 'No hay libros con portada que coincidan con el filtro. Desmarca «Solo con portada» para buscar en todo el catálogo.'
        : 'No hay libros que coincidan con la búsqueda.';
    }
    $('#btnMas').hidden = lista.length <= estado.visibles;
    $('#contador').textContent = lista.length
      ? lista.length.toLocaleString('es-ES') + (lista.length === 1 ? ' libro' : ' libros')
        + (lista.length > estado.visibles ? ' · mostrando ' + trozo.length : '')
      : '';
    const port = $('#portada');
    if (port) port.classList.toggle('con-filtros', hayFiltrosActivos());
    pintarChipsFiltros();
  }

  function pintarPortadaDatos() {
    const libs = estado.libros;
    const cuenta = (e) => libs.filter((l) => l.estado === e).length;
    const conPortada = libs.filter((l) => l.portadas && l.portadas.length).length;
    $('#datosPortada').innerHTML =
      '<b>' + libs.length.toLocaleString('es-ES') + '</b> libros en el catálogo · ' +
      '<b class="n-disponible">' + cuenta('Disponible').toLocaleString('es-ES') + '</b> disponibles · ' +
      (cuenta('Prestado') ? '<b class="n-prestado">' + cuenta('Prestado').toLocaleString('es-ES') + '</b> prestados · ' : '') +
      '<b class="n-donado">' + cuenta('Donado').toLocaleString('es-ES') + '</b> donados · ' +
      '<b>' + conPortada.toLocaleString('es-ES') + '</b> con portada';
    const prov = estado.sesion.proveedor ? ' · ' + estado.sesion.proveedor : '';
    $('#pieNota').textContent = 'Catálogo con ' + libs.length.toLocaleString('es-ES') + ' libros' + prov + '.';
    const boxUlt = $('#ultimoLibro');
    if (boxUlt) {
      const recMap = mapaRecientes();
      const ultimo = libs.slice().sort((a, b) => {
        const ia = recMap.get(a.id) || { fecha: '', orden: -1 };
        const ib = recMap.get(b.id) || { fecha: '', orden: -1 };
        return ib.fecha.localeCompare(ia.fecha) || (ib.orden - ia.orden);
      })[0] || null;
      const fechaMostrar = ultimo ? fechaISO(ultimo.fechaEntrada) : '';
      if (ultimo) {
        const fechaBonita = fechaMostrar ? fechaMostrar.split('-').reverse().join('/') : '';
        boxUlt.innerHTML = 'Último libro añadido: <button type="button" class="portada-ultimo-btn" data-id="' +
          escap(ultimo.id) + '">«' + escap(ultimo.titulo) + '»</button>' +
          (fechaBonita ? ' · ' + escap(fechaBonita) : '');
        boxUlt.hidden = false;
      } else {
        boxUlt.hidden = true;
      }
    }
  }

  function pintarFiltrosCategoria() {
    const conteo = new Map();
    const editoriales = new Map();
    for (const l of estado.libros) {
      const s = l.signatura || '';
      if (s) conteo.set(s, (conteo.get(s) || 0) + 1);
      const e = l.editorial || '';
      if (e) editoriales.set(e, (editoriales.get(e) || 0) + 1);
    }
    const opciones = Array.from(conteo.entries()).sort((a, b) => b[1] - a[1]);
    const selSig = $('#selSignatura');
    const sigElegida = selSig.value;
    selSig.innerHTML = '<option value="">Todas las categorías</option>' +
      opciones.map(([s, n]) => `<option value="${escap(s)}">${escap(s)} (${n})</option>`).join('');
    if (opciones.some(([s]) => s === sigElegida)) selSig.value = sigElegida;
    $('#listaSignaturas').innerHTML = CATEGORIAS_OFICIALES.map((s) => `<option value="${escap(s)}">`).join('');

    const eds = Array.from(editoriales.entries()).sort((a, b) => a[0].localeCompare(b[0], 'es'));
    const selEd = $('#selEditorial');
    const edElegida = selEd.value;
    selEd.innerHTML = '<option value="">Todas las editoriales</option>' +
      eds.map(([e, n]) => `<option value="${escap(e)}">${escap(e)} (${n})</option>`).join('');
    if (eds.some(([e]) => e === edElegida)) selEd.value = edElegida;
  }

  /* ------------------------------------------------------------ detalle */
  function imagenesDe(l) {
    const lista = [];
    for (const n of (l.portadas || [])) lista.push({ nombre: n, tipo: 'Portada' });
    for (const n of (l.contraportadas || [])) lista.push({ nombre: n, tipo: 'Contraportada' });
    return lista;
  }

  function abrirDetalle(id) {
    const l = estado.libros.find((x) => x.id === id);
    if (!l) return;
    estado.detalleId = id;
    estado.imagenActiva = 0;
    pintarDetalle();
    const panel = $('#panelDetalle');
    if (!panel.open) panel.showModal();
    if (location.hash !== '#libro/' + encodeURIComponent(id)) history.replaceState(null, '', '#libro/' + encodeURIComponent(id));
  }

  function cerrarDetalle() {
    const panel = $('#panelDetalle');
    if (panel.open) panel.close();
    estado.detalleId = null;
    if (location.hash) history.replaceState(null, '', location.pathname);
  }

  function pintarDetalle() {
    const l = estado.libros.find((x) => x.id === estado.detalleId);
    if (!l) return;
    const imagenes = imagenesDe(l);
    if (estado.imagenActiva >= imagenes.length) estado.imagenActiva = 0;
    const activa = imagenes[estado.imagenActiva] || imagenes[0];
    const socio = estado.sesion.logueado;

    const posIdx = estado.ultimaLista.findIndex((x) => x.id === l.id);
    const nav = $('#detNav');
    if (nav) {
      if (posIdx >= 0 && estado.ultimaLista.length > 1) {
        nav.hidden = false;
        $('#detPosicion').textContent = (posIdx + 1) + ' / ' + estado.ultimaLista.length;
        $('#btnDetalleAnt').disabled = posIdx === 0;
        $('#btnDetalleSig').disabled = posIdx >= estado.ultimaLista.length - 1;
      } else {
        nav.hidden = true;
      }
    }

    const meta = [
      l.autor ? ['Autor', l.autor, 'autor', l.autor] : null,
      l.editorial ? ['Editorial', l.editorial, 'editorial', l.editorial] : null,
      l.signatura ? ['Categoría', l.signatura, 'signatura', l.signatura] : null,
      tieneEstanteria(l) ? ['Ubicación', ubicacion(l), 'estanteria', String(l.estanteria)] : null,
      l.paginas ? ['Páginas', l.paginas] : null,
      l.genero && norm(l.genero) !== norm(l.signatura) ? ['Género', l.genero] : null,
      l.fechaPublicacion ? ['Publicación', l.fechaPublicacion] : null,
      l.fechaEntrada ? ['Entrada', l.fechaEntrada] : null,
      l.fechaSalida && l.estado === 'Donado' ? ['Donado el', l.fechaSalida] : null
    ].filter(Boolean);

    $('#detEtiqueta').textContent = 'Ficha del catálogo' + (l.fila ? ' · fila ' + l.fila : '');

    $('#detCuerpo').innerHTML = `
      <div class="detalle">
        <div class="detalle-imagenes">
          <div class="detalle-principal${activa ? ' ampliable' : ''}" id="detPrincipal">
            ${activa
              ? `<img id="detImagen" src="${urlMedia('img', activa.nombre)}" data-fallback="${img(activa.nombre)}" alt="${escap(activa.tipo)} de ${escap(l.titulo)}"><span class="detalle-tipo-pista">${escap(activa.tipo)}</span><span class="detalle-zoom-pista">Ampliar</span>`
              : cubiertaTipograficaHTML(l)}
          </div>
          <div class="detalle-miniaturas" id="detMiniaturas">
            ${imagenes.map((im, i) => `
              <button type="button" class="${i === estado.imagenActiva ? 'activa' : ''}" data-indice="${i}" title="${escap(im.tipo)}">
                <img src="${img(im.nombre)}" data-fallback="${urlMedia('img', im.nombre)}" alt="" loading="lazy">
                ${socio ? `<span class="quitar" data-quitar="${escap(im.nombre)}" title="Quitar imagen">×</span>` : ''}
              </button>`).join('')}
          </div>
          <p class="nota">${imagenes.length ? escap(activa.tipo) + ' · ' + imagenes.length + (imagenes.length === 1 ? ' imagen' : ' imágenes') + ' · toca para ampliar' : 'Este libro todavía no tiene foto'}</p>
        </div>

        <div class="detalle-info">
          <h2>${escap(l.titulo)}</h2>
          ${l.autor ? `<p class="detalle-autor"><button type="button" class="detalle-enlace-filtro" data-filtrar-autor="${escap(l.autor)}" title="Ver más libros de ${escap(l.autor)}">${escap(l.autor)}</button></p>` : ''}
          <p class="estado-linea"><span class="insignia insignia-${l.estado || 'vacia'}"><i></i>${escap(ETIQUETA_ESTADO[l.estado] || l.estado)}</span></p>

          ${meta.length ? `<dl class="detalle-meta">${meta.map(([k, v, fk, fv]) =>
            `<div><dt>${escap(k)}</dt><dd>${fk
              ? `<button type="button" class="detalle-enlace-filtro" data-filtrar-${fk}="${escap(fv)}">${escap(v)}</button>`
              : escap(v)}</dd></div>`).join('')}</dl>` : ''}
          ${l.sinopsis ? `<p class="detalle-sinopsis">${escap(l.sinopsis)}</p>` : '<p class="detalle-sinopsis nota">Sin sinopsis todavía.</p>'}
          <div class="detalle-seccion">
            <h3>Observaciones</h3>
            <p class="detalle-observaciones ${l.observaciones ? '' : 'vacia'}">${l.observaciones ? escap(l.observaciones) : 'Sin observaciones'}</p>
          </div>
          ${l.infoArchivo ? `<a class="enlace-doc" href="${urlMedia('doc', l.infoArchivo)}">Descargar ficha original (${escap(l.infoArchivo)})</a>` : ''}
          ${socio && l._meta ? `<p class="detalle-origen">
            <span class="origen-tag ${l._meta.origen === 'web' ? 'origen-tag-web' : 'origen-tag-hoja'}">${l._meta.origen === 'web' ? 'Creado en web' : 'Hoja / Excel'}</span>
            <span>${escap([
              l._meta.origen === 'web' && l._meta.creadoPor ? 'por ' + l._meta.creadoPor : '',
              l._meta.origen === 'web' && l._meta.creadoEn ? fechaHora(l._meta.creadoEn) : '',
              l._meta.modificadoPor && (l._meta.modificadoPor !== l._meta.creadoPor || l._meta.origen !== 'web')
                ? 'última edición: ' + l._meta.modificadoPor + (l._meta.modificadoEn ? ' (' + fechaHora(l._meta.modificadoEn) + ')' : '')
                : ''
            ].filter(Boolean).join(' · ') || 'Importado o añadido desde la hoja')}</span>
          </p>` : ''}

          <div class="detalle-seccion solo-socios-detalle">
            <h3>Cambiar el estado</h3>
            <div class="estados">
              ${['Disponible', 'Prestado', 'Donado'].map((e) =>
                `<button type="button" data-estado="${e}" class="${l.estado === e ? 'activo' : ''}"><i class="punto punto-${e.toLowerCase()}"></i>${e}</button>`).join('')}
            </div>
          </div>

          <div class="detalle-seccion solo-socios-detalle">
            <h3>Portadas y ficha</h3>
            <div class="detalle-acciones">
              <label class="boton boton-contorno">${(l.portadas && l.portadas.length) ? 'Cambiar portada' : 'Añadir portada'}
                <input type="file" accept=".jpg,.jpeg,.png,.webp,image/*" data-subir="portada" hidden></label>
              <label class="boton boton-contorno">${(l.contraportadas && l.contraportadas.length) ? 'Cambiar contraportada' : 'Añadir contraportada'}
                <input type="file" accept=".jpg,.jpeg,.png,.webp,image/*" data-subir="contraportada" hidden></label>
              <label class="boton boton-contorno">${l.infoArchivo ? 'Cambiar documento' : 'Subir documento'}
                <input type="file" accept=".docx,.txt,.md,.pdf" data-subir="info" hidden></label>
              <button class="boton boton-contorno" type="button" id="btnEditarFicha">Editar ficha</button>
              ${estado.sesion.esAdmin ? '<button class="boton boton-peligro" type="button" id="btnEliminarLibro">Eliminar libro</button>' : ''}
            </div>
            <div id="editorFicha" hidden></div>
          </div>
        </div>
      </div>`;
  }

  function pintarVisor() {
    const l = estado.libros.find((x) => x.id === estado.detalleId);
    if (!l) return;
    const imagenes = imagenesDe(l);
    if (!imagenes.length) { $('#panelVisor').close(); return; }
    if (estado.imagenActiva >= imagenes.length) estado.imagenActiva = 0;
    const im = imagenes[estado.imagenActiva];
    $('#visorTitulo').textContent = l.titulo + ' · ' + im.tipo + (imagenes.length > 1 ? ' (' + (estado.imagenActiva + 1) + '/' + imagenes.length + ')' : '');
    const elImg = $('#visorImg');
    elImg.src = urlMedia('img', im.nombre);
    elImg.dataset.fallback = img(im.nombre);
    elImg.alt = im.tipo + ' de ' + l.titulo;
    $('#btnVisorAnt').hidden = imagenes.length < 2;
    $('#btnVisorSig').hidden = imagenes.length < 2;
    $('#visorLienzo').classList.remove('zoom');
    $('#btnVisorZoom').setAttribute('aria-pressed', 'false');
    $('#btnVisorZoom').textContent = 'Ampliar';
  }

  function abrirVisor() {
    const l = estado.libros.find((x) => x.id === estado.detalleId);
    if (!l || !imagenesDe(l).length) return;
    pintarVisor();
    const dlg = $('#panelVisor');
    if (!dlg.open) dlg.showModal();
  }

  function navegarDetalle(delta) {
    const posIdx = estado.ultimaLista.findIndex((x) => x.id === estado.detalleId);
    if (posIdx < 0) return;
    const next = estado.ultimaLista[posIdx + delta];
    if (next) abrirDetalle(next.id);
  }

  function editorFicha(l) {
    const feRaw = String(l.fechaEntrada || '').trim();
    const fsRaw = String(l.fechaSalida || '').trim();
    const feIso = /^\d{4}-\d{2}-\d{2}$/.test(feRaw) ? feRaw : '';
    const fsIso = /^\d{4}-\d{2}-\d{2}$/.test(fsRaw) ? fsRaw : '';
    return `
      <form class="formulario editor-ficha-form" id="formEditar">
        <div class="formulario-rejilla">
          <label class="campo ancho"><span>Título *</span><input type="text" name="titulo" value="${escap(l.titulo)}" required></label>
          <label class="campo"><span>Autor</span><input type="text" name="autor" value="${escap(l.autor || '')}"></label>
          <label class="campo"><span>Editorial</span><input type="text" name="editorial" value="${escap(l.editorial || '')}"></label>
          <label class="campo"><span>Categoría</span><select name="signatura">${opcionesCategoriaSelect(l.signatura)}</select></label>
          <label class="campo"><span>Estantería</span><input type="text" name="estanteria" value="${escap(l.estanteria || '')}"></label>
          <label class="campo"><span>Balda</span><input type="text" name="balda" value="${escap(l.balda || '')}"></label>
          <label class="campo"><span>Páginas</span><input type="text" name="paginas" value="${escap(l.paginas || '')}"></label>
          <label class="campo"><span>Publicación</span><input type="text" name="fechaPublicacion" value="${escap(l.fechaPublicacion || '')}"></label>
          <label class="campo"><span>Fecha de entrada${feRaw && !feIso ? ' (' + escap(feRaw) + ')' : ''}</span><input type="date" name="fechaEntrada" value="${escap(feIso)}" data-inicial="${escap(feIso)}"></label>
          <label class="campo"><span>Fecha de salida${fsRaw && !fsIso ? ' (' + escap(fsRaw) + ')' : ''}</span><input type="date" name="fechaSalida" value="${escap(fsIso)}" data-inicial="${escap(fsIso)}"></label>
          <label class="campo ancho"><span>Sinopsis</span><textarea name="sinopsis" rows="5">${escap(l.sinopsis || '')}</textarea></label>
          <label class="campo ancho"><span>Observaciones</span><input type="text" name="observaciones" value="${escap(l.observaciones || '')}"></label>
        </div>
        <p class="error" id="editarError" role="alert" hidden></p>
        <div class="formulario-acciones">
          <button class="boton boton-contorno" type="button" id="btnCancelarEdicion">Cancelar</button>
          <button class="boton boton-principal" type="submit">Guardar</button>
        </div>
      </form>`;
  }

  function actualizarLibroLocal(libro) {
    if (!libro) return;
    const i = estado.libros.findIndex((x) => x.id === libro.id);
    if (i >= 0) estado.libros[i] = libro;
    else estado.libros.push(libro);
  }

  async function guardarLibro(id, campos) {
    const actual = estado.libros.find((x) => x.id === id);
    if (!actual) throw new Error('Libro no encontrado.');
    const res = await api('/api/libros/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': actual._revision || '' },
      body: JSON.stringify(campos)
    });
    actualizarLibroLocal(res.libro);
    return res;
  }

  async function subirArchivo(id, tipo, archivo) {
    const actual = estado.libros.find((x) => x.id === id);
    if (!actual) throw new Error('Libro no encontrado.');
    const fd = new FormData();
    fd.append('tipo', tipo);
    fd.append('archivo', archivo, archivo.name);
    const res = await api('/api/libros/' + encodeURIComponent(id) + '/media', {
      method: 'POST',
      headers: { 'If-Match': actual._revision || '' },
      body: fd
    });
    actualizarLibroLocal(res.libro);
    return res.libro;
  }

  async function quitarMedia(id, nombre) {
    const actual = estado.libros.find((x) => x.id === id);
    if (!actual) throw new Error('Libro no encontrado.');
    const res = await api('/api/libros/' + encodeURIComponent(id) + '/media?archivo=' + encodeURIComponent(nombre), {
      method: 'DELETE',
      headers: { 'If-Match': actual._revision || '' }
    });
    actualizarLibroLocal(res.libro);
    return res.libro;
  }

  /* ------------------------------------------------------------ sesión */
  function pintarSesion() {
    const s = estado.sesion;
    document.body.classList.toggle('socio', !!s.logueado);
    $('#btnAcceso').textContent = s.logueado ? (s.usuario || 'Socio') : 'Entrar';
    $('#btnNuevoLibro').hidden = !s.logueado;
    $('#btnAjustes').hidden = !s.logueado;
    $('#btnRevision').hidden = !s.logueado;
    $('#btnHistorial').hidden = !s.logueado;
    const btnGuia = $('#btnGuia');
    if (btnGuia) btnGuia.hidden = !s.logueado;
    $('#avisoConexion').hidden = !s.error;
    $('#avisoConexion').textContent = s.error || '';
    if (estado.libros.length || s.proveedor) pintarPortadaDatos();
  }

  function activarTabAjustes(tab) {
    const btn = $('[data-tab-ajustes="' + tab + '"]');
    const elegido = (btn && !btn.hidden) ? tab : 'catalogo';
    estado.tabAjustes = elegido;
    $$('[data-tab-ajustes]').forEach((b) => {
      const activo = b.dataset.tabAjustes === elegido;
      b.classList.toggle('activa', activo);
      b.setAttribute('aria-selected', activo ? 'true' : 'false');
    });
    $$('[data-panel-ajustes]').forEach((p) => {
      p.hidden = p.dataset.panelAjustes !== elegido;
    });
  }

  function pintarAjustes() {
    const s = estado.sesion;
    const etiquetaRol = s.esAdmin ? 'administrador' : 'socio';
    const nombreExtra = s.nombre && !s.principal ? ' · ' + s.nombre : '';
    $('#ajustesUsuarioTexto').textContent = 'Sesión iniciada como «' + (s.usuario || 'socio') + '»' + nombreExtra + ' (' + etiquetaRol + ').';
    $('#estadoNube').textContent = (s.proveedor || 'Nube') + ' · ' +
      (s.ultimaSincronizacion ? 'Última comprobación: ' + fechaHora(s.ultimaSincronizacion) : 'Sin comprobación previa.') +
      (s.error ? ' · ' + s.error : '');
    $('#seccionImportar').hidden = !s.independiente;
    $('#seccionUsuarios').hidden = !s.esAdmin;
    $('#seccionActividad').hidden = !s.esAdmin;
    $('#seccionMiClave').hidden = !(s.logueado && !s.principal);
    $('#tabBtnSocios').hidden = !s.esAdmin;
    $('#tabBtnCuenta').hidden = !s.logueado;
    const tieneLibros = estado.libros.length > 0;
    $('#btnImportarExcel').disabled = tieneLibros;
    $('#archivoImportar').disabled = tieneLibros;
    $('#importarNota').textContent = tieneLibros
      ? 'El catálogo ya tiene ' + estado.libros.length.toLocaleString('es-ES') + ' libros. La importación inicial solo se habilita con el catálogo vacío para proteger las ediciones.'
      : 'Selecciona el Excel preparado (manantial-nube.xlsx) o el listado original con columnas A:K.';
    pintarMiActividad();
    activarTabAjustes(estado.tabAjustes);
  }

  function pintarMiActividad() {
    const s = estado.sesion;
    const met = $('#miActividadMetricas');
    const lst = $('#miActividadLista');
    const res = $('#miActividadResumen');
    if (!met || !lst || !res) return;
    if (!s.logueado || !s.usuario) {
      res.textContent = '';
      met.innerHTML = '';
      lst.innerHTML = '';
      return;
    }
    const yo = String(s.usuario).trim().toLowerCase();
    const hace30d = Date.now() - 30 * 86400000;
    const misLibros = estado.libros
      .filter((l) => l._meta && l._meta.origen === 'web' && String(l._meta.creadoPor || '').trim().toLowerCase() === yo)
      .slice()
      .sort((a, b) => String((b._meta && b._meta.creadoEn) || '').localeCompare(String((a._meta && a._meta.creadoEn) || '')));
    const en30d = misLibros.filter((l) => {
      const ts = Date.parse((l._meta && l._meta.creadoEn) || '');
      return Number.isFinite(ts) && ts >= hace30d;
    }).length;
    const ultimo = misLibros[0] || null;
    res.textContent = misLibros.length
      ? 'Resumen de los libros que has dado de alta desde la web con tu cuenta «' + s.usuario + '».'
      : 'Todavía no has dado de alta ningún libro desde la web con tu cuenta «' + s.usuario + '».';
    met.innerHTML =
      '<div class="mi-metrica"><span>Libros añadidos</span><b>' + misLibros.length.toLocaleString('es-ES') + '</b></div>' +
      '<div class="mi-metrica"><span>Últimos 30 días</span><b>' + en30d.toLocaleString('es-ES') + '</b></div>' +
      '<div class="mi-metrica"><span>Último subido</span>' +
        (ultimo
          ? '<button type="button" class="mi-metrica-btn" data-id="' + escap(ultimo.id) + '" title="' + escap(ultimo.titulo) + '">' + escap(ultimo.titulo) + '</button>' +
            '<small>' + escap(ultimo._meta && ultimo._meta.creadoEn ? fechaHora(ultimo._meta.creadoEn) : (ultimo.fechaEntrada || '')) + '</small>'
          : '<b>—</b>') +
      '</div>';
    lst.innerHTML = misLibros.length ? misLibros.slice(0, 200).map((l) => {
      const fecha = (l._meta && l._meta.creadoEn) ? fechaHora(l._meta.creadoEn) : (l.fechaEntrada || '');
      const donde = [fecha, tieneEstanteria(l) ? ubicacion(l).replace('Estantería ', 'Est. ') : '', l.estado || ''].filter(Boolean).join(' · ');
      return '<button type="button" class="revision-fila pulsable" data-id="' + escap(l.id) + '">' +
        '<span class="texto"><span class="titulo">' + escap(l.titulo) + '</span>' +
        '<span class="sub">' + escap([l.autor, l.editorial, l.signatura].filter(Boolean).join(' · ')) + '</span></span>' +
        '<span class="donde">' + escap(donde) + '</span></button>';
    }).join('') : '<p class="revision-vacio">Cuando añadas libros desde «Añadir libro», aparecerán listados aquí.</p>';
  }

  function pintarUsuarios(lista) {
    const caja = $('#listaUsuarios');
    if (!caja) return;
    const usuarios = Array.isArray(lista) ? lista : [];
    caja.innerHTML = usuarios.length ? usuarios.map((u) => {
      const esAdmin = u.rol === 'admin';
      const sub = [u.nombre, u.creado ? 'alta ' + fechaHora(u.creado) : ''].filter(Boolean).join(' · ');
      return '<div class="usuario-fila">' +
        '<div class="usuario-info">' +
          '<div class="usuario-cabecera">' +
            '<span class="usuario-nombre">' + escap(u.usuario) + '</span>' +
            '<span class="insignia-rol' + (esAdmin ? ' insignia-rol-admin' : '') + '">' + (esAdmin ? 'Administrador' : 'Socio') + '</span>' +
          '</div>' +
          (sub ? '<p class="usuario-sub">' + escap(sub) + '</p>' : '') +
        '</div>' +
        (u.principal ? '' : '<div class="usuario-acciones">' +
          '<button class="boton boton-contorno boton-pequeno" type="button" data-clave-usuario="' + escap(u.usuario) + '">Cambiar clave</button>' +
          '<button class="boton boton-peligro boton-pequeno" type="button" data-borrar-usuario="' + escap(u.usuario) + '">Eliminar</button>' +
        '</div>') +
      '</div>';
    }).join('') : '<p class="revision-vacio">Todavía no hay socios dados de alta.</p>';
  }

  async function cargarUsuarios() {
    if (!estado.sesion.esAdmin) return;
    try {
      const data = await api('/api/usuarios');
      pintarUsuarios(data.usuarios);
    } catch (e) {
      $('#listaUsuarios').innerHTML = '<p class="revision-vacio">' + escap(e.message) + '</p>';
    }
  }

  let actividadActual = null;

  function pintarActividad(data) {
    actividadActual = data;
    const tot = (data && data.totales) || { total: 0, web: 0, hoja: 0 };
    const lista = (data && data.usuarios) || [];
    $('#actividadResumen').textContent =
      Number(tot.web || 0).toLocaleString('es-ES') + ' libro' + (tot.web === 1 ? '' : 's') + ' creado' + (tot.web === 1 ? '' : 's') + ' desde la web · ' +
      Number(tot.hoja || 0).toLocaleString('es-ES') + ' desde Hoja / Excel (total ' + Number(tot.total || 0).toLocaleString('es-ES') + ').';
    $('#actividadTabla').innerHTML = lista.length ? '<table class="actividad-tabla">' +
      '<thead><tr><th>Usuario</th><th class="num">Altas web</th><th class="num">Últ. 30 d</th><th class="num">Ediciones</th><th class="num">Archivos</th><th>Última actividad</th></tr></thead>' +
      '<tbody>' + lista.map((u) =>
        '<tr>' +
          '<td><strong>' + escap(u.usuario) + '</strong>' + (u.nombre ? '<small>' + escap(u.nombre) + '</small>' : '') + '</td>' +
          '<td class="num">' + Number(u.altas || 0).toLocaleString('es-ES') + '</td>' +
          '<td class="num">' + Number(u.altas30d || 0).toLocaleString('es-ES') + '</td>' +
          '<td class="num">' + Number(u.ediciones || 0).toLocaleString('es-ES') + '</td>' +
          '<td class="num">' + Number(u.archivos || 0).toLocaleString('es-ES') + '</td>' +
          '<td>' + (u.ultimaActividad ? escap(fechaHora(u.ultimaActividad)) : '—') + '</td>' +
        '</tr>'
      ).join('') + '</tbody></table>' : '<p class="revision-vacio">Todavía no hay actividad registrada.</p>';
  }

  async function cargarActividad() {
    if (!estado.sesion.esAdmin) return;
    try { pintarActividad(await api('/api/actividad')); }
    catch (e) { $('#actividadTabla').innerHTML = '<p class="revision-vacio">' + escap(e.message) + '</p>'; }
  }

  function descargarActividadCsv() {
    const lista = (actividadActual && actividadActual.usuarios) || [];
    const cabecera = ['Usuario', 'Nombre', 'Rol', 'Altas_web_total', 'Altas_ultimos_30d', 'Ediciones', 'Archivos_subidos', 'Ultima_actividad'];
    const filas = lista.map((u) => [u.usuario, u.nombre, u.rol, u.altas, u.altas30d, u.ediciones, u.archivos, u.ultimaActividad]
      .map((v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"').join(';'));
    const texto = '\uFEFF' + cabecera.join(';') + '\r\n' + filas.join('\r\n');
    const blob = new Blob([texto], { type: 'text/csv;charset=utf-8' });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = 'actividad-socios-' + hoyISO() + '.csv';
    enlace.click();
    setTimeout(() => URL.revokeObjectURL(enlace.href), 5000);
  }

  let origenActual = null;

  function pintarOrigen(o) {
    origenActual = o;
    const caja = $('#seccionOrigen');
    const tabBtn = $('#tabBtnNube');
    const esNube = Boolean(o && (o.tipo === 'google' || o.tipo === 'microsoft'));
    if (!esNube) {
      caja.hidden = true;
      if (tabBtn) tabBtn.hidden = true;
      if (estado.tabAjustes === 'nube') activarTabAjustes('catalogo');
      return;
    }
    caja.hidden = false;
    if (tabBtn) tabBtn.hidden = false;
    $('#origenError').hidden = true;
    const esGoogle = o.tipo === 'google';
    const editable = Boolean(o.editable);
    $('#origenTitulo').textContent = esGoogle ? 'Hoja de Google Sheets y carpeta de Drive' : 'Excel y carpeta de Microsoft 365';
    $('#origenAyuda').textContent = editable
      ? (esGoogle
        ? 'Pega el enlace completo de Google Sheets / Drive o solo su ID. Si los archivos pertenecen a otra cuenta, compártelos con permiso de Editor con la cuenta conectada. Antes de guardar se comprueba el acceso sin alterar el catálogo actual.'
        : 'Introduce los IDs reales de la unidad, el Excel y la carpeta en OneDrive/SharePoint. Antes de guardar se comprueba el acceso sin alterar el catálogo actual.')
      : 'Enlaces conectados actualmente al catálogo. Puedes abrirlos o copiarlos; solo el administrador puede modificarlos.';
    $('#campoOrigenDrive').hidden = esGoogle;
    $('#origenDriveId').required = !esGoogle && editable;
    $('#origenDriveId').value = o.driveId || '';
    $('#origenSheetLabel').textContent = esGoogle ? (editable ? 'Hoja de Google Sheets (enlace o ID)' : 'Hoja de Google Sheets') : 'ID del archivo Excel';
    $('#origenFolderLabel').textContent = esGoogle ? (editable ? 'Carpeta de fotos en Google Drive (enlace o ID)' : 'Carpeta de fotos en Google Drive') : 'ID de la carpeta de fotos';
    $('#origenSheetId').value = esGoogle ? (o.sheetUrl || o.sheetId || '') : (o.excelId || '');
    $('#origenFolderId').value = esGoogle ? (o.folderUrl || o.folderId || '') : (o.folderId || '');
    $('#origenSheetName').value = o.sheetName || 'Catalogo';
    ['origenDriveId', 'origenSheetId', 'origenFolderId', 'origenSheetName'].forEach((id) => {
      const inp = $('#' + id);
      if (inp) inp.readOnly = !editable;
    });
    const btnGuardar = $('#btnGuardarOrigen');
    if (btnGuardar) btnGuardar.hidden = !editable;
    const aHoja = $('#enlaceAbrirHoja');
    const aCarpeta = $('#enlaceAbrirCarpeta');
    if (esGoogle && o.sheetUrl) { aHoja.href = o.sheetUrl; aHoja.hidden = false; } else { aHoja.hidden = true; }
    if (esGoogle && o.folderUrl) { aCarpeta.href = o.folderUrl; aCarpeta.hidden = false; } else { aCarpeta.hidden = true; }
  }

  async function cargarOrigen() {
    try { pintarOrigen(await api('/api/origen')); }
    catch (e) { $('#seccionOrigen').hidden = true; }
  }

  function resetClavesAjustes() {
    ['nuevoSocioClave', 'miClaveActual', 'miClaveNueva'].forEach((id) => {
      const inp = $('#' + id);
      const btn = $('[data-ver-clave="' + id + '"]');
      if (inp) inp.type = 'password';
      if (btn) {
        btn.textContent = 'Mostrar';
        btn.setAttribute('aria-pressed', 'false');
        btn.setAttribute('aria-label', 'Mostrar contraseña');
      }
    });
  }

  function abrirAjustes(tabInicial) {
    estado.tabAjustes = tabInicial || 'catalogo';
    pintarAjustes();
    $('#origenEstado').hidden = true;
    $('#origenError').hidden = true;
    $('#usuariosError').hidden = true;
    $('#miClaveError').hidden = true;
    $('#miClaveEstado').hidden = true;
    resetClavesAjustes();
    $('#panelAjustes').showModal();
    cargarOrigen();
    if (estado.sesion.esAdmin) { cargarUsuarios(); cargarActividad(); }
    cargarSalud();
  }

  /* ------------------------------------------- revisión del catálogo */
  let revisionGrupo = 'sinFoto';

  const GRUPOS_REVISION = [
    { id: 'altas', nombre: 'Nuevos en el listado' },
    { id: 'bajas', nombre: 'Ya no están' },
    { id: 'sinFoto', nombre: 'Sin foto' },
    { id: 'sinUbicacion', nombre: 'Sin ubicación' },
    { id: 'incompletos', nombre: 'Ficha incompleta' },
    { id: 'sinEstado', nombre: 'Sin estado' },
    { id: 'origenWeb', nombre: 'Creados en web' },
    { id: 'origenHoja', nombre: 'Desde hoja / Excel' }
  ];

  function librosDeGrupo(g) {
    const L = estado.libros;
    const nov = estado.novedades || { altas: [], bajas: [] };
    if (g === 'altas') return (nov.altas || []).map((a) => L.find((l) => l.id === a.id) || a);
    if (g === 'bajas') return (nov.bajas || []).map((b) => Object.assign({ titulo: b.titulo, autor: b.autor, _baja: true }, b));
    if (g === 'sinFoto') return L.filter((l) => !(l.portadas && l.portadas.length));
    if (g === 'sinUbicacion') return L.filter((l) => !tieneEstanteria(l));
    if (g === 'incompletos') return L.filter((l) => !l.autor && !l.editorial);
    if (g === 'sinEstado') return L.filter((l) => !l.estado);
    if (g === 'origenWeb') return L.filter((l) => l._meta && l._meta.origen === 'web');
    if (g === 'origenHoja') return L.filter((l) => !l._meta || l._meta.origen !== 'web');
    return [];
  }

  function revisionLista() {
    const texto = norm($('#revisionBuscar').value);
    const est = $('#revisionEstanteria').value;
    const estFiltro = $('#revisionEstado').value;
    let lista = librosDeGrupo(revisionGrupo);
    if (estFiltro) {
      lista = estFiltro === '__sin__' ? lista.filter((l) => !l.estado) : lista.filter((l) => l.estado === estFiltro);
    }
    if (texto) lista = lista.filter((l) => norm([l.titulo, l.autor, l.editorial, l.signatura, l._meta?.creadoPor].join(' ')).includes(texto));
    if (est !== '') lista = lista.filter((l) => String(l.estanteria ?? '') === est);
    return lista.slice().sort((a, b) => {
      const ua = claveEstante(a);
      const ub = claveEstante(b);
      if (ua !== ub) return ua.localeCompare(ub, 'es');
      return claveTitulo(a.titulo || '').localeCompare(claveTitulo(b.titulo || ''), 'es');
    });
  }

  function pintarRevision() {
    const nov = estado.novedades || { altas: [], bajas: [], primeraVez: true, generado: '' };
    $('#revisionResumen').textContent = nov.primeraVez
      ? 'Revisa aquí los libros sin foto, sin ubicación, con ficha incompleta o sin estado. Cuando haya cambios externos desde Excel/Sheets, verás también las altas y bajas.'
      : 'Última comparación: ' + fechaHora(nov.generado) + ' · ' +
        (nov.altas || []).length + ' libros nuevos y ' + (nov.bajas || []).length + ' que ya no están en el listado.';

    $('#revisionGrupos').innerHTML = GRUPOS_REVISION.map((g) => {
      const n = (g.id === 'altas' || g.id === 'bajas') ? (nov[g.id] || []).length : librosDeGrupo(g.id).length;
      return '<button type="button" data-grupo="' + g.id + '" class="' + (g.id === revisionGrupo ? 'activa' : '') + '">' +
        g.nombre + ' <b>' + n.toLocaleString('es-ES') + '</b></button>';
    }).join('');

    const sel = $('#revisionEstanteria');
    const ests = Array.from(new Set(librosDeGrupo(revisionGrupo).filter(tieneEstanteria).map((l) => String(l.estanteria))))
      .sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    const elegida = sel.value;
    sel.innerHTML = '<option value="">Todas</option>' + ests.map((e) => '<option value="' + escap(e) + '">' + escap(e) + '</option>').join('');
    if (ests.includes(elegida)) sel.value = elegida;

    const lista = revisionLista();
    const trozo = lista.slice(0, 300);
    $('#revisionContador').textContent = lista.length
      ? lista.length.toLocaleString('es-ES') + (lista.length === 1 ? ' libro' : ' libros') +
        (lista.length > trozo.length ? ' · mostrando los primeros ' + trozo.length : '')
      : (librosDeGrupo(revisionGrupo).length ? 'Ningún libro coincide con el filtro.' : '');

    const pista = $('#revisionPista');
    const todos = librosDeGrupo(revisionGrupo);
    const donados = todos.filter((l) => l.estado === 'Donado').length;
    if (!$('#revisionEstado').value && !$('#revisionBuscar').value && donados >= 5 && donados < todos.length &&
        (revisionGrupo === 'sinFoto' || revisionGrupo === 'sinUbicacion' || revisionGrupo === 'incompletos')) {
      pista.hidden = false;
      pista.textContent = 'De estos ' + todos.length.toLocaleString('es-ES') + ' hay ' + donados.toLocaleString('es-ES') +
        ' que están donados (ya se regalaron, por eso no tienen foto ni estantería) y ' +
        (todos.length - donados).toLocaleString('es-ES') + ' que sí pueden necesitar atención. ' +
        'Elige «Disponible» en el filtro de estado para ver solo esos.';
    } else {
      pista.hidden = true;
    }

    $('#revisionLista').innerHTML = trozo.length ? trozo.map((l) => {
      const etiqueta = l.id && !l._baja ? 'button' : 'div';
      const autorAlta = (revisionGrupo === 'origenWeb' && l._meta && l._meta.creadoPor) ? 'por ' + l._meta.creadoPor : '';
      const donde = [autorAlta, tieneEstanteria(l) ? ubicacion(l).replace('Estantería ', 'Est. ') : '', l.estado || '', l._baja ? 'baja en el listado' : '']
        .filter(Boolean).join(' · ');
      return '<' + etiqueta + ' class="revision-fila ' + (etiqueta === 'button' ? 'pulsable' : '') + '" ' +
        (etiqueta === 'button' ? 'type="button" data-id="' + escap(l.id) + '"' : '') + '>' +
        '<span class="texto"><span class="titulo">' + escap(l.titulo || '') + '</span>' +
        '<span class="sub">' + escap([l.autor, l.editorial, l.observaciones].filter(Boolean).join(' · ')) + '</span></span>' +
        '<span class="donde">' + escap(donde) + '</span></' + etiqueta + '>';
    }).join('') : '<p class="revision-vacio">No hay libros en esta lista.</p>';

    pintarDiagnostico();
  }

  /* ------------------------------------------- diagnóstico de archivos */
  function diagnosticoFila(it) {
    if (it.archivo) {
      return '<div class="revision-fila diagnostico-fila-archivo">' +
        '<span class="texto"><span class="titulo">' + escap(it.texto || '') + '</span>' +
        (it.detalle ? '<span class="sub">' + escap(it.detalle) + '</span>' : '') + '</span>' +
        '<button type="button" class="boton boton-contorno boton-pequeno" data-asignar-archivo="' + escap(it.archivo) + '">Asignar…</button></div>';
    }
    const etiqueta = it.id ? 'button' : 'div';
    return '<' + etiqueta + ' class="revision-fila ' + (it.id ? 'pulsable' : '') + '" ' +
      (it.id ? 'type="button" data-id="' + escap(it.id) + '"' : '') + '>' +
      '<span class="texto"><span class="titulo">' + escap(it.texto || '') + '</span>' +
      (it.detalle ? '<span class="sub">' + escap(it.detalle) + '</span>' : '') + '</span></' + etiqueta + '>';
  }

  let archivoPorAsignar = '';

  function pintarAsignarResultados() {
    const filtro = norm($('#asignarBuscar').value);
    let lista = estado.libros;
    if (filtro) {
      lista = lista.filter((l) => norm([l.titulo, l.autor, l.editorial].join(' ')).includes(filtro));
    }
    const trozo = lista.slice().sort((a, b) => claveTitulo(a.titulo).localeCompare(claveTitulo(b.titulo), 'es')).slice(0, 60);
    $('#asignarResultados').innerHTML = trozo.length ? trozo.map((l) =>
      '<button type="button" class="revision-fila pulsable" data-asignar-libro="' + escap(l.id) + '">' +
        '<span class="texto"><span class="titulo">' + escap(l.titulo) + '</span>' +
        '<span class="sub">' + escap([l.autor, l.editorial, l.estado].filter(Boolean).join(' · ')) + '</span></span>' +
        '<span class="donde">' + escap(tieneEstanteria(l) ? ubicacion(l).replace('Estantería ', 'Est. ') : '') + '</span></button>'
    ).join('') : '<p class="revision-vacio">No hay libros que coincidan con la búsqueda.</p>';
  }

  function abrirAsignar(nombreArchivo) {
    archivoPorAsignar = nombreArchivo;
    $('#asignarArchivoNombre').textContent = 'Archivo: «' + nombreArchivo + '»';
    $('#asignarError').hidden = true;
    const ext = (nombreArchivo.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    const esDoc = ['.docx', '.pdf', '.txt', '.md'].includes(ext);
    const sel = $('#asignarTipo');
    Array.from(sel.options).forEach((opt) => {
      opt.disabled = esDoc ? opt.value !== 'info' : opt.value === 'info';
    });
    if (esDoc) sel.value = 'info';
    else if (/\s0?2[a-z]?\./i.test(nombreArchivo)) sel.value = 'contraportada';
    else sel.value = 'portada';
    const pista = nombreArchivo
      .replace(/\.[^.]+$/, '')
      .replace(/\s+0?[123][a-z]?$/i, '')
      .replace(/,\s*(el|la|los|las|un|una)$/i, '')
      .trim();
    const hayPista = pista && estado.libros.some((l) => norm(l.titulo).includes(norm(pista)));
    $('#asignarBuscar').value = hayPista ? pista : '';
    pintarAsignarResultados();
    $('#panelAsignar').showModal();
    setTimeout(() => $('#asignarBuscar').focus(), 40);
  }

  function pintarDiagnostico() {
    const caja = $('#diagnosticoCaja');
    if (!caja) return;
    caja.hidden = false;
    const diag = estado.diagnostico || { avisos: [], totalArchivos: 0 };
    const avisos = (diag.avisos || []).filter((a) => (a.items || []).length);
    const total = avisos.reduce((n, a) => n + a.items.length, 0);
    $('#diagnosticoTotal').textContent = total
      ? total.toLocaleString('es-ES') + ' aviso' + (total === 1 ? '' : 's') +
        ' en ' + avisos.length + ' grupo' + (avisos.length === 1 ? '' : 's')
      : 'todo correcto';
    $('#diagnosticoResumen').textContent = 'Se han revisado ' +
      Number(diag.totalArchivos || 0).toLocaleString('es-ES') +
      ' archivos disponibles en la carpeta configurada.';
    $('#diagnosticoLista').innerHTML = avisos.length ? avisos.map((a) =>
      '<section class="diagnostico-grupo">' +
        '<h4>' + escap(a.nombre) + ' <b>' + (a.items || []).length.toLocaleString('es-ES') + '</b></h4>' +
        (a.detalle ? '<p class="nota">' + escap(a.detalle) + '</p>' : '') +
        '<div class="revision-lista">' + (a.items || []).slice(0, 60).map(diagnosticoFila).join('') + '</div>' +
        ((a.items || []).length > 60
          ? '<p class="nota">Se muestran los primeros 60 de ' + a.items.length.toLocaleString('es-ES') + '.</p>' : '') +
      '</section>'
    ).join('') : '<p class="revision-vacio">No se han encontrado archivos que falten ni duplicados.</p>';
  }

  async function abrirRevision() {
    const panel = $('#panelRevision');
    if (!panel.open) panel.showModal();
    try { estado.novedades = await api('/api/novedades'); } catch (e) { estado.novedades = { altas: [], bajas: [], primeraVez: true }; }
    try { estado.diagnostico = await api('/api/diagnostico'); } catch (e) { estado.diagnostico = { avisos: [], totalArchivos: 0 }; }
    pintarRevision();
  }

  function descargarRevisionCsv() {
    const lista = revisionLista();
    const cabecera = ['Titulo', 'Autor', 'Editorial', 'Categoria', 'Estanteria', 'Balda', 'Estado', 'Observaciones', 'Origen', 'CreadoPor'];
    const filas = lista.map((l) => [l.titulo, l.autor, l.editorial, l.signatura, l.estanteria, l.balda, l.estado, l.observaciones,
      l._meta && l._meta.origen === 'web' ? 'Web' : 'Hoja / Excel', (l._meta && l._meta.creadoPor) || '']
      .map((v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"').join(';'));
    const texto = '\uFEFF' + cabecera.join(';') + '\r\n' + filas.join('\r\n');
    const blob = new Blob([texto], { type: 'text/csv;charset=utf-8' });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    const grupo = (GRUPOS_REVISION.find((g) => g.id === revisionGrupo) || {}).nombre || revisionGrupo;
    enlace.download = 'revision-' + grupo.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + hoyISO() + '.csv';
    enlace.click();
    setTimeout(() => URL.revokeObjectURL(enlace.href), 5000);
  }

  /* ------------------------------------------- mapa de estanterías */
  const mapaEstado = new Map();

  function mapaChip(l) {
    const ayuda = (ETIQUETA_ESTADO[l.estado] || 'Sin estado') + (l.autor ? ' · ' + l.autor : '');
    return '<button type="button" class="mapa-libro" data-id="' + escap(l.id) + '" title="' + escap(ayuda) + '">' +
      '<span class="punto ' + (l.estado ? 'punto-' + norm(l.estado) : 'punto-vacia') + '"></span>' +
      '<span class="mapa-libro-texto"><b>' + escap(l.titulo) + '</b>' +
      (l.autor ? '<small>' + escap(l.autor) + '</small>' : '') + '</span></button>';
  }

  function claveBalda(a, b) {
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b, 'es', { numeric: true });
  }

  function pintarMapa() {
    const filtro = norm($('#mapaBuscar').value);
    const estantes = new Map();
    let total = 0, donados = 0;
    for (const l of estado.libros) {
      if (l.estado === 'Donado') { donados++; continue; }
      if (filtro && !norm([l.titulo, l.autor, l.editorial, l.signatura].join(' ')).includes(filtro)) continue;
      const est = tieneEstanteria(l) ? String(l.estanteria) : '';
      const balda = l.balda ? String(l.balda) : '';
      if (!estantes.has(est)) estantes.set(est, new Map());
      const baldas = estantes.get(est);
      if (!baldas.has(balda)) baldas.set(balda, []);
      baldas.get(balda).push(l);
      total++;
    }
    const listaEstantes = Array.from(estantes.keys()).sort((a, b) => {
      if (a === '') return 1;
      if (b === '') return -1;
      const na = parseFloat(a.replace(',', '.'));
      const nb = parseFloat(b.replace(',', '.'));
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
      return a.localeCompare(b, 'es', { numeric: true });
    });
    const conEstante = listaEstantes.filter((e) => e !== '').length;
    $('#mapaResumen').textContent = total.toLocaleString('es-ES') +
      (total === 1 ? ' libro' : ' libros') + ' en ' + conEstante +
      (conEstante === 1 ? ' estantería' : ' estanterías') +
      (donados ? ' · ' + donados.toLocaleString('es-ES') + ' donados no se muestran' : '') +
      (filtro ? ' · filtro: «' + $('#mapaBuscar').value.trim() + '»' : '');
    $('#mapaEstantes').innerHTML = listaEstantes.length ? listaEstantes.map((est) => {
      const baldas = estantes.get(est);
      const librosEstante = Array.from(baldas.values()).reduce((n, x) => n + x.length, 0);
      const listaBaldas = Array.from(baldas.keys()).sort(claveBalda);
      const abierta = !!filtro || mapaEstado.get(est) === true;
      return '<details class="mapa-estante" data-est="' + escap(est) + '"' + (abierta ? ' open' : '') + '>' +
        '<summary class="mapa-estante-cabecera"><h3>' + (est !== '' ? 'Estantería ' + escap(est) : 'Sin estantería') + '</h3>' +
        '<span>' + librosEstante.toLocaleString('es-ES') + ' libro' + (librosEstante === 1 ? '' : 's') + '</span>' +
        '<i class="mapa-flecha" aria-hidden="true"></i></summary>' +
        listaBaldas.map((balda) => {
          const libros = baldas.get(balda).slice().sort((a, b) =>
            claveTitulo(a.titulo).localeCompare(claveTitulo(b.titulo), 'es'));
          const etiqueta = (!balda || balda === '0')
            ? (est !== '' ? 'Sin balda concreta' : 'Sin ubicación')
            : 'Balda ' + escap(balda);
          return '<div class="mapa-balda"><p class="mapa-balda-titulo"><span>' + etiqueta + '</span>' +
            '<b>' + libros.length + ' libro' + (libros.length === 1 ? '' : 's') + '</b></p>' +
            '<div class="mapa-libros">' + libros.map(mapaChip).join('') + '</div></div>';
        }).join('') +
        '</details>';
    }).join('') : '<p class="revision-vacio">No hay libros que mostrar' + (filtro ? ' con ese filtro.' : '.') + '</p>';

    $$('.mapa-estante', $('#mapaEstantes')).forEach((d) => {
      d.addEventListener('toggle', () => { mapaEstado.set(d.dataset.est, d.open); actualizarBotonMapa(); });
    });
    actualizarBotonMapa();
  }

  function actualizarBotonMapa() {
    const detalles = $$('.mapa-estante', $('#mapaEstantes'));
    const boton = $('#btnMapaTodo');
    if (!boton) return;
    boton.hidden = !detalles.length;
    boton.textContent = detalles.length && detalles.every((d) => d.open) ? 'Plegar todo' : 'Desplegar todo';
  }

  function mapaTodo() {
    const detalles = $$('.mapa-estante', $('#mapaEstantes'));
    if (!detalles.length) return;
    const abrir = !detalles.every((d) => d.open);
    detalles.forEach((d) => { d.open = abrir; mapaEstado.set(d.dataset.est, abrir); });
    actualizarBotonMapa();
  }

  function abrirMapa() {
    const panel = $('#panelMapa');
    if (!panel.open) panel.showModal();
    $('#mapaBuscar').value = '';
    pintarMapa();
  }

  /* ------------------------------------------- historial de cambios */
  const ETIQUETA_ACCION = {
    estado: 'Estado', ficha: 'Ficha', alta: 'Alta', baja: 'Eliminado', archivo: 'Archivos',
    deshacer: 'Deshacer', importacion: 'Importación'
  };
  const SERIES_HISTORIAL = [
    { clave: 'altas', etiqueta: 'Añadidos', singular: 'añadido', plural: 'añadidos' },
    { clave: 'prestados', etiqueta: 'Prestados', singular: 'prestado', plural: 'prestados' },
    { clave: 'donados', etiqueta: 'Donados', singular: 'donado', plural: 'donados' },
    { clave: 'devueltos', etiqueta: 'Devueltos', singular: 'devuelto', plural: 'devueltos' },
    { clave: 'ediciones', etiqueta: 'Ediciones', singular: 'edición', plural: 'ediciones' }
  ];
  const ETIQUETA_PERIODO = {
    '7d': 'Últimos 7 días',
    '30d': 'Últimos 30 días',
    '12m': 'Últimos 12 meses',
    todo: 'Todo el historial registrado'
  };
  const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

  function clasificarEventoHistorial(e) {
    if (!e || e.deshecho || e.accion === 'deshacer' || e.accion === 'importacion') return null;
    if (e.accion === 'alta') return 'altas';
    if (e.antes && e.despues && (e.antes.estado || '') !== (e.despues.estado || '')) {
      if (e.despues.estado === 'Prestado') return 'prestados';
      if (e.despues.estado === 'Donado') return 'donados';
      if (e.despues.estado === 'Disponible') return 'devueltos';
      return 'ediciones';
    }
    if (e.accion === 'ficha' || e.accion === 'estado' || e.accion === 'archivo') return 'ediciones';
    return null;
  }

  function claveDiaLocal(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function claveMesLocal(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }

  function inicioSemanaLocal(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = (x.getDay() + 6) % 7; // lunes = 0
    x.setDate(x.getDate() - diff);
    return x;
  }

  function nuevoCuboHistorial(clave, etiqueta, etiquetaLarga) {
    return { clave, etiqueta, etiquetaLarga, altas: 0, prestados: 0, donados: 0, devueltos: 0, ediciones: 0, total: 0 };
  }

  function construirCubosHistorial(eventos, periodo) {
    const ahora = new Date();
    const hoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
    const cubos = [];
    const mapa = new Map();

    const agregarDias = (desde, hasta) => {
      const cur = new Date(desde.getFullYear(), desde.getMonth(), desde.getDate());
      while (cur <= hasta) {
        const k = claveDiaLocal(cur);
        const c = nuevoCuboHistorial(
          k,
          cur.getDate() + ' ' + MESES_CORTOS[cur.getMonth()],
          cur.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
        );
        cubos.push(c);
        mapa.set(k, c);
        cur.setDate(cur.getDate() + 1);
      }
    };

    const agregarSemanas = (desde, hasta) => {
      const cur = inicioSemanaLocal(desde);
      const fin = inicioSemanaLocal(hasta);
      while (cur <= fin) {
        const dom = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 6);
        const k = claveDiaLocal(cur);
        const c = nuevoCuboHistorial(
          k,
          cur.getDate() + ' ' + MESES_CORTOS[cur.getMonth()],
          'Semana del ' + cur.getDate() + ' ' + MESES_CORTOS[cur.getMonth()] + ' al ' +
            dom.getDate() + ' ' + MESES_CORTOS[dom.getMonth()] + ' ' + dom.getFullYear()
        );
        cubos.push(c);
        mapa.set(k, c);
        cur.setDate(cur.getDate() + 7);
      }
    };

    const agregarMeses = (desde, hasta) => {
      const cur = new Date(desde.getFullYear(), desde.getMonth(), 1);
      const fin = new Date(hasta.getFullYear(), hasta.getMonth(), 1);
      let anioAnterior = -1;
      while (cur <= fin) {
        const k = claveMesLocal(cur);
        const y = cur.getFullYear();
        const etiq = MESES_CORTOS[cur.getMonth()] + (y !== anioAnterior ? ' ' + String(y).slice(-2) : '');
        anioAnterior = y;
        const c = nuevoCuboHistorial(
          k,
          etiq,
          cur.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })
        );
        cubos.push(c);
        mapa.set(k, c);
        cur.setMonth(cur.getMonth() + 1);
      }
    };

    let modo = 'dia';
    if (periodo === '7d') {
      const d0 = new Date(hoy); d0.setDate(d0.getDate() - 6);
      agregarDias(d0, hoy);
    } else if (periodo === '30d') {
      const d0 = new Date(hoy); d0.setDate(d0.getDate() - 29);
      agregarDias(d0, hoy);
    } else if (periodo === '12m') {
      modo = 'mes';
      const m0 = new Date(hoy.getFullYear(), hoy.getMonth() - 11, 1);
      agregarMeses(m0, hoy);
    } else {
      const fechas = eventos.map((x) => x.fecha).filter(Boolean);
      if (!fechas.length) {
        const d0 = new Date(hoy); d0.setDate(d0.getDate() - 6);
        agregarDias(d0, hoy);
      } else {
        let minD = fechas[0], maxD = fechas[0];
        for (const f of fechas) {
          if (f < minD) minD = f;
          if (f > maxD) maxD = f;
        }
        const inicio = new Date(minD.getFullYear(), minD.getMonth(), minD.getDate());
        const fin = maxD > hoy ? new Date(maxD.getFullYear(), maxD.getMonth(), maxD.getDate()) : hoy;
        const diasSpan = Math.round((fin - inicio) / 86400000) + 1;
        if (diasSpan <= 35) {
          const d0 = diasSpan < 7 ? new Date(fin.getFullYear(), fin.getMonth(), fin.getDate() - 6) : inicio;
          agregarDias(d0, fin);
        } else if (diasSpan <= 180) {
          modo = 'semana';
          agregarSemanas(inicio, fin);
        } else {
          modo = 'mes';
          agregarMeses(inicio, fin);
        }
      }
    }

    for (const ev of eventos) {
      const k = modo === 'mes'
        ? claveMesLocal(ev.fecha)
        : (modo === 'semana' ? claveDiaLocal(inicioSemanaLocal(ev.fecha)) : claveDiaLocal(ev.fecha));
      const c = mapa.get(k);
      if (!c) continue;
      c[ev.tipo]++;
      c.total++;
    }
    return cubos;
  }

  function escalaEjeY(maxVal) {
    if (maxVal <= 4) return { techo: 4, pasos: 4 };
    const pasoBruto = maxVal / 4;
    const mag = Math.pow(10, Math.floor(Math.log10(pasoBruto)));
    const normP = pasoBruto / mag;
    const paso = (normP <= 1 ? 1 : normP <= 2 ? 2 : normP <= 5 ? 5 : 10) * mag;
    const pasos = Math.max(2, Math.ceil(maxVal / paso));
    return { techo: pasos * paso, pasos };
  }

  function rutaBarraSuperior(x, y, w, h, r) {
    const x2 = x + w, y2 = y + h;
    return 'M' + x.toFixed(1) + ',' + y2.toFixed(1) +
      ' L' + x.toFixed(1) + ',' + (y + r).toFixed(1) +
      ' Q' + x.toFixed(1) + ',' + y.toFixed(1) + ' ' + (x + r).toFixed(1) + ',' + y.toFixed(1) +
      ' L' + (x2 - r).toFixed(1) + ',' + y.toFixed(1) +
      ' Q' + x2.toFixed(1) + ',' + y.toFixed(1) + ' ' + x2.toFixed(1) + ',' + (y + r).toFixed(1) +
      ' L' + x2.toFixed(1) + ',' + y2.toFixed(1) + ' Z';
  }

  function pintarDetalleCuboHistorial(idx) {
    const barra = $('#historialDetalle');
    const cubos = estado.historialCubos || [];
    if (!barra) return;
    $$('#historialSvgWrap .hg-col-bg').forEach((el) => {
      el.classList.toggle('activa', Number(el.dataset.idx) === idx);
    });
    estado.historialCuboActivo = idx;
    const c = cubos[idx];
    if (!c) {
      barra.innerHTML = '<span>Pasa el cursor o toca cualquier barra para ver el desglose.</span>';
      return;
    }
    const ocultas = estado.historialSeriesOcultas || {};
    const visibles = SERIES_HISTORIAL.filter((s) => !ocultas[s.clave]);
    const totalVis = visibles.reduce((acc, s) => acc + c[s.clave], 0);
    const partes = visibles
      .filter((s) => c[s.clave] > 0)
      .map((s) => '<span class="historial-detalle-item">' +
        '<span class="historial-kpi-punto hg-c-' + s.clave + '"></span>' +
        c[s.clave].toLocaleString('es-ES') + ' ' + (c[s.clave] === 1 ? s.singular : s.plural) +
      '</span>');
    const titulo = c.etiquetaLarga.charAt(0).toUpperCase() + c.etiquetaLarga.slice(1);
    barra.innerHTML = '<strong>' + escap(titulo) + '</strong>' +
      (partes.length ? partes.join('') : '<span>Sin movimientos en las categorías visibles</span>') +
      '<span class="historial-detalle-total">' + totalVis.toLocaleString('es-ES') +
        (totalVis === 1 ? ' movimiento' : ' movimientos') + '</span>';
  }

  function pintarGraficoHistorial(cambios, usuarioElegido) {
    const caja = $('#historialGrafico');
    if (!caja) return;
    if (!cambios.length) {
      caja.hidden = true;
      estado.historialCubos = [];
      return;
    }
    caja.hidden = false;

    const eventos = [];
    for (const e of cambios) {
      if (usuarioElegido && (e.usuario || '') !== usuarioElegido) continue;
      const tipo = clasificarEventoHistorial(e);
      if (!tipo) continue;
      const fecha = new Date(e.fecha);
      if (isNaN(fecha.getTime())) continue;
      eventos.push({ tipo, fecha });
    }

    const periodo = estado.historialPeriodo || '30d';
    const cubos = construirCubosHistorial(eventos, periodo);
    estado.historialCubos = cubos;

    const totales = { altas: 0, prestados: 0, donados: 0, devueltos: 0, ediciones: 0 };
    let totalPeriodo = 0;
    for (const c of cubos) {
      for (const s of SERIES_HISTORIAL) totales[s.clave] += c[s.clave];
      totalPeriodo += c.total;
    }

    const tituloEl = $('#historialGraficoTitulo');
    if (tituloEl) tituloEl.textContent = usuarioElegido ? 'Actividad de ' + usuarioElegido : 'Actividad total';
    const subEl = $('#historialGraficoSub');
    if (subEl) {
      subEl.textContent = (ETIQUETA_PERIODO[periodo] || '') + ' · ' +
        totalPeriodo.toLocaleString('es-ES') + (totalPeriodo === 1 ? ' movimiento' : ' movimientos');
    }

    $$('#historialPeriodos [data-periodo]').forEach((b) => {
      const activo = b.dataset.periodo === periodo;
      b.classList.toggle('activo', activo);
      b.setAttribute('aria-pressed', activo ? 'true' : 'false');
    });

    const ocultas = estado.historialSeriesOcultas || {};
    const kpisEl = $('#historialKpis');
    if (kpisEl) {
      kpisEl.innerHTML = SERIES_HISTORIAL.map((s) => {
        const activa = !ocultas[s.clave];
        return '<button type="button" class="historial-kpi' + (activa ? '' : ' inactiva') +
          '" data-serie="' + s.clave + '" aria-pressed="' + (activa ? 'true' : 'false') + '">' +
          '<span class="historial-kpi-cab"><span class="historial-kpi-punto hg-c-' + s.clave + '"></span>' +
            escap(s.etiqueta) + '</span>' +
          '<b>' + totales[s.clave].toLocaleString('es-ES') + '</b>' +
        '</button>';
      }).join('');
    }

    const visibles = SERIES_HISTORIAL.filter((s) => !ocultas[s.clave]);
    let maxY = 0;
    for (const c of cubos) {
      const suma = visibles.reduce((acc, s) => acc + c[s.clave], 0);
      if (suma > maxY) maxY = suma;
    }

    const W = 760, H = 184;
    const padL = 36, padR = 12, padT = 14, padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const { techo: techoY, pasos: lineas } = escalaEjeY(maxY);
    const n = Math.max(1, cubos.length);
    const pasoX = plotW / n;
    const anchoBarra = Math.max(4, Math.min(34, pasoX * 0.64));

    const partesSvg = [];
    for (let i = 0; i <= lineas; i++) {
      const valor = Math.round((techoY * i) / lineas);
      const y = (padT + plotH - (plotH * i) / lineas).toFixed(1);
      partesSvg.push(
        '<line class="' + (i === 0 ? 'hg-base' : 'hg-grid') + '" x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '"></line>' +
        '<text class="hg-axis" x="' + (padL - 7) + '" y="' + (Number(y) + 3.5).toFixed(1) + '" text-anchor="end">' + valor.toLocaleString('es-ES') + '</text>'
      );
    }

    const pasoEtiq = n <= 12 ? 1 : Math.ceil(n / 7);
    for (let i = 0; i < cubos.length; i++) {
      const c = cubos[i];
      const cx = padL + i * pasoX + pasoX / 2;
      const colX = (padL + i * pasoX).toFixed(1);
      partesSvg.push('<rect class="hg-col-bg" data-idx="' + i + '" x="' + colX + '" y="' + padT + '" width="' + pasoX.toFixed(1) + '" height="' + plotH + '" rx="4"></rect>');

      let acumulado = 0;
      const segmentos = visibles.filter((s) => c[s.clave] > 0);
      for (let j = 0; j < segmentos.length; j++) {
        const s = segmentos[j];
        const v = c[s.clave];
        const yInf = padT + plotH - (acumulado / techoY) * plotH;
        acumulado += v;
        const ySup = padT + plotH - (acumulado / techoY) * plotH;
        const hSeg = Math.max(1.5, yInf - ySup);
        const bx = cx - anchoBarra / 2;
        const r = j === segmentos.length - 1 ? Math.min(3, anchoBarra / 2, hSeg) : 0;
        if (r > 0.5) {
          partesSvg.push('<path class="hg-bar-' + s.clave + '" d="' + rutaBarraSuperior(bx, ySup, anchoBarra, hSeg, r) + '"></path>');
        } else {
          partesSvg.push('<rect class="hg-bar-' + s.clave + '" x="' + bx.toFixed(1) + '" y="' + ySup.toFixed(1) + '" width="' + anchoBarra.toFixed(1) + '" height="' + hSeg.toFixed(1) + '"></rect>');
        }
      }

      const mostrarEtiq = i === 0 || i === cubos.length - 1 || (i % pasoEtiq === 0 && (cubos.length - 1 - i) >= Math.ceil(pasoEtiq / 2));
      if (mostrarEtiq) {
        const anchor = i === 0 && n > 12 ? 'start' : (i === cubos.length - 1 && n > 12 ? 'end' : 'middle');
        const tx = anchor === 'start' ? padL : (anchor === 'end' ? W - padR : cx);
        partesSvg.push('<text class="hg-axis" x="' + tx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anchor + '">' + escap(c.etiqueta) + '</text>');
      }

      const resumenAria = c.etiquetaLarga + ': ' + visibles.reduce((a, s) => a + c[s.clave], 0) + ' movimientos';
      partesSvg.push(
        '<rect class="hg-hit" data-idx="' + i + '" tabindex="0" role="button" aria-label="' + escap(resumenAria) +
        '" x="' + colX + '" y="' + padT + '" width="' + pasoX.toFixed(1) + '" height="' + plotH + '"></rect>'
      );
    }

    if (maxY === 0) {
      partesSvg.push('<text class="hg-vacio" x="' + (padL + plotW / 2).toFixed(1) + '" y="' + (padT + plotH / 2 + 4).toFixed(1) + '" text-anchor="middle">Sin movimientos registrados en este periodo</text>');
    }

    const wrap = $('#historialSvgWrap');
    if (wrap) {
      wrap.innerHTML = '<svg class="historial-svg" viewBox="0 0 ' + W + ' ' + H +
        '" role="img" aria-label="Gráfico de actividad de la biblioteca">' + partesSvg.join('') + '</svg>';
    }

    let defecto = -1;
    for (let i = cubos.length - 1; i >= 0; i--) {
      if (visibles.some((s) => cubos[i][s.clave] > 0)) { defecto = i; break; }
    }
    pintarDetalleCuboHistorial(defecto);
  }
  const NOMBRE_CAMPO = {
    titulo: 'Título', autor: 'Autor', editorial: 'Editorial', signatura: 'Categoría',
    estanteria: 'Estantería', balda: 'Balda', estado: 'Estado', fechaEntrada: 'Entrada',
    fechaSalida: 'Salida', observaciones: 'Observaciones', paginas: 'Páginas',
    sinopsis: 'Sinopsis', genero: 'Género', fechaPublicacion: 'Publicación',
    portadas: 'Portada', contraportadas: 'Contraportada', infoArchivo: 'Documento'
  };

  function resumenCambio(e) {
    if (e.accion === 'alta') return 'Libro añadido al catálogo';
    if (e.accion === 'baja') return 'Libro eliminado del catálogo';
    if (e.accion === 'importacion') return 'Catálogo importado desde Excel';
    if (!e.antes || !e.despues) return '';
    const partes = [];
    for (const k of Object.keys(NOMBRE_CAMPO)) {
      const a = e.antes[k], d = e.despues[k];
      if (JSON.stringify(a ?? '') === JSON.stringify(d ?? '')) continue;
      if (k === 'portadas' || k === 'contraportadas' || k === 'infoArchivo') {
        const tiene = Array.isArray(d) ? d.length > 0 : Boolean(d);
        partes.push(NOMBRE_CAMPO[k] + (tiene ? ' actualizada' : ' quitada'));
      } else if (k === 'sinopsis') {
        partes.push('Sinopsis editada');
      } else {
        partes.push(NOMBRE_CAMPO[k] + ': ' + (a || '—') + ' → ' + (d || '—'));
      }
    }
    return partes.slice(0, 4).join(' · ') + (partes.length > 4 ? ' (+' + (partes.length - 4) + ')' : '');
  }

  function fechaHora(iso) {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso || '')
      : d.toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function historialEntrada(e) {
    const puedeBaja = e.accion === 'baja' && e.antes && !e.deshecho && estado.sesion.esAdmin;
    const puede = puedeBaja || (e.accion !== 'deshacer' && e.antes && e.despues && !e.deshecho);
    const detalle = resumenCambio(e);
    const meta = [fechaHora(e.fecha), e.usuario, e.deshecho ? 'deshecho' : ''].filter(Boolean).join(' · ');
    const accionEtiqueta = (e.accion === 'ficha' && e.antes && e.despues &&
      Object.keys(NOMBRE_CAMPO).filter((k) => JSON.stringify(e.antes[k] ?? '') !== JSON.stringify(e.despues[k] ?? '')).join(',') === 'estado')
      ? 'Estado'
      : (ETIQUETA_ACCION[e.accion] || e.accion);
    const enlazable = e.libroId && estado.libros.some((b) => b.id === e.libroId);
    return '<article class="historial-fila' + (e.deshecho ? ' deshecho' : '') + '"' +
      (enlazable ? ' data-id="' + escap(e.libroId) + '"' : '') + '>' +
      '<span class="insignia-accion">' + escap(accionEtiqueta) + '</span>' +
      '<div class="historial-texto">' +
        '<p class="historial-titulo">' + escap(e.titulo || (e.accion === 'importacion' ? 'Importación inicial' : '—')) + '</p>' +
        (detalle ? '<p class="historial-detalle">' + escap(detalle) + '</p>' : '') +
        '<p class="historial-meta">' + escap(meta) + '</p>' +
      '</div>' +
      (puede ? '<button type="button" class="boton boton-contorno boton-pequeno" data-deshacer="' + escap(e.id) + '">Deshacer</button>' : '') +
    '</article>';
  }

  function pintarHistorial() {
    const h = estado.historial || { cambios: [] };
    const cambios = h.cambios || [];
    const total = cambios.length;
    const selU = $('#historialUsuario');
    if (selU) {
      const usuarios = Array.from(new Set(cambios.map((e) => e.usuario).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'es'));
      const actual = selU.value;
      selU.innerHTML = '<option value="">Todos</option>' + usuarios.map((u) => '<option value="' + escap(u) + '">' + escap(u) + '</option>').join('');
      if (usuarios.includes(actual)) selU.value = actual;
    }
    const usuarioElegido = selU ? selU.value : '';
    pintarGraficoHistorial(cambios, usuarioElegido);
    const filtro = norm($('#historialBuscar').value);
    const lista = cambios.filter((e) => {
      if (usuarioElegido && (e.usuario || '') !== usuarioElegido) return false;
      if (filtro && !norm([e.titulo, resumenCambio(e), e.usuario, e.accion].join(' ')).includes(filtro)) return false;
      return true;
    });
    const hayFiltro = Boolean(filtro || usuarioElegido);
    $('#historialResumen').textContent = total
      ? (hayFiltro
        ? lista.length.toLocaleString('es-ES') + ' coincidencias de ' + total.toLocaleString('es-ES') + ' cambios registrados.'
        : total.toLocaleString('es-ES') + ' cambios registrados desde la web (se conservan los últimos 1.500). Los deshechos quedan como testigo.')
      : 'Todavía no hay cambios registrados desde la web.';
    $('#historialLista').innerHTML = lista.length
      ? lista.slice(0, 200).map(historialEntrada).join('')
      : '<p class="revision-vacio">' + (total
        ? 'Ningún cambio coincide con el filtro.'
        : 'Aquí aparecerán los cambios de estado, ediciones y subidas de archivos con opción de deshacer.') + '</p>';
  }

  async function abrirHistorial() {
    const panel = $('#panelHistorial');
    if (!panel.open) panel.showModal();
    try { estado.historial = await api('/api/historial'); } catch (e) { estado.historial = { cambios: [] }; }
    pintarHistorial();
  }

  /* ------------------------------------------- estado del sistema (salud) */
  function tamano(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' GB';
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' MB';
    if (b >= 1024) return Math.round(b / 1024).toLocaleString('es-ES') + ' KB';
    return b.toLocaleString('es-ES') + ' B';
  }

  function hace(iso) {
    const ms = Date.now() - new Date(iso).getTime();
    if (!isFinite(ms) || ms < 0) return '';
    const min = Math.round(ms / 60000);
    if (min < 1) return 'hace unos segundos';
    if (min < 60) return 'hace ' + min + ' min';
    const h = Math.floor(min / 60);
    if (h < 48) return 'hace ' + h + ' h' + (min % 60 ? ' y ' + (min % 60) + ' min' : '');
    return 'hace ' + Math.round(h / 24) + ' días';
  }

  function saludFila(nivel, titulo, detalle) {
    return '<div class="salud-fila">' +
      '<span class="salud-punto salud-' + nivel + '"></span>' +
      '<div class="salud-texto"><b>' + escap(titulo) + '</b>' +
      (detalle ? '<small>' + escap(detalle) + '</small>' : '') + '</div></div>';
  }

  function pintarSalud(s) {
    const filas = [];
    let problemas = 0;
    const nivel = (bien, siMal) => {
      if (!bien) problemas++;
      return bien ? 'ok' : (siMal || 'mal');
    };

    filas.push(saludFila('ok', 'Servidor en marcha',
      s.servidor.proveedor + ' · Node ' + s.servidor.node +
      ' · desde ' + fechaHora(s.servidor.desde) + ' (' + hace(s.servidor.desde) + ')'));

    const c = s.catalogo || {};
    let detCat = Number(c.total || 0).toLocaleString('es-ES') + ' libros · ' +
      Number(c.disponibles || 0).toLocaleString('es-ES') + ' disponibles · ' +
      Number(c.conPortada || 0).toLocaleString('es-ES') + ' con portada';
    let nivelCat = 'ok';
    if (c.actualizando) { nivelCat = 'aviso'; detCat += ' · sincronizando ahora…'; }
    else if (c.error) { nivelCat = 'mal'; problemas++; detCat += ' · último error: ' + c.error; }
    else if (c.ultimaSincronizacion) { detCat += ' · última comprobación ' + fechaHora(c.ultimaSincronizacion); }
    filas.push(saludFila(nivelCat, 'Catálogo y sincronización', detCat));

    if (s.diagnostico) {
      filas.push(saludFila(nivel(s.diagnostico.totalAvisos === 0, 'aviso'), 'Diagnóstico de archivos',
        s.diagnostico.totalAvisos === 0
          ? 'Sin avisos (' + Number(s.diagnostico.totalArchivos || 0).toLocaleString('es-ES') + ' archivos)'
          : s.diagnostico.totalAvisos + ' aviso(s) · míralos en Revisión'));
    }

    const t = s.tamanos || {};
    let detAlm = 'Datos ' + tamano(t.datos) + ' · archivos ' + tamano(t.media) + ' · caché ' + tamano(t.cache) +
      (t.cacheLimite ? ' / ' + tamano(t.cacheLimite) : '');
    let nivelAlm = 'ok';
    if (t.limite > 0) {
      const pct = Math.min(100, Math.round(((t.total || 0) / t.limite) * 100));
      detAlm += ' · total ' + tamano(t.total) + ' de ' + tamano(t.limite) + ' (' + pct + '%)';
      if (pct >= 90) { nivelAlm = 'mal'; problemas++; }
      else if (pct >= 75) { nivelAlm = 'aviso'; problemas++; }
    } else if (t.libreDisco > 0) {
      detAlm += ' · libre ' + tamano(t.libreDisco);
    }
    filas.push(saludFila(nivelAlm, 'Almacenamiento en el servidor', detAlm));

    $('#saludLista').innerHTML = filas.join('');
    const resumen = $('#saludResumen');
    resumen.textContent = problemas ? problemas + ' cosa(s) a revisar' : 'todo correcto';
    resumen.className = 'nota ' + (problemas ? 'salud-resumen-mal' : 'salud-resumen-ok');
  }

  async function cargarSalud() {
    try { pintarSalud(await api('/api/salud')); }
    catch (e) { $('#saludLista').innerHTML = '<p class="nota">No se ha podido consultar el estado: ' + escap(e.message) + '</p>'; }
  }

  /* ------------------------------------------------------------ arranque */
  async function cargarSesion() {
    try { estado.sesion = await api('/api/estado'); } catch (e) { /* sin conexión */ }
    pintarSesion();
  }

  async function cargarLibros() {
    const datos = await api('/api/libros');
    estado.libros = datos.libros || [];
    estado.version = datos.generado || '';
    pintarPortadaDatos();
    pintarFiltrosCategoria();
    pintar(false);
    if ($('#panelDetalle').open && estado.detalleId) pintarDetalle();
    if ($('#panelAjustes').open) pintarAjustes();
    if ($('#panelRevision').open) {
      try { estado.novedades = await api('/api/novedades'); } catch (e) { /* nada */ }
      try { estado.diagnostico = await api('/api/diagnostico'); } catch (e) { /* nada */ }
      pintarRevision();
    }
    if ($('#panelMapa').open) pintarMapa();
    if ($('#panelHistorial').open) {
      try { estado.historial = await api('/api/historial'); } catch (e) { /* nada */ }
      pintarHistorial();
    }
  }

  /* -------------------------------------------------- aviso y refresco en vivo */
  async function aplicarCambioVersion(nuevaVersion) {
    const caja = $('#avisoCatalogo');
    if (!nuevaVersion || !estado.version || nuevaVersion === estado.version) return;
    const ocupado = $('#panelDetalle').open || $('#panelRevision').open || $('#panelAjustes').open ||
      $('#panelNuevo').open || $('#campoBuscar').value.trim() !== '';
    if (!ocupado) {
      try {
        await cargarLibros();
        toast('Catálogo actualizado');
        caja.hidden = true;
      } catch (e) { /* reintentará en la siguiente revisión */ }
    } else {
      $('#avisoCatalogoTexto').textContent = 'El catálogo se ha actualizado';
      $('#btnActualizarVista').hidden = false;
      caja.hidden = false;
    }
  }

  async function revisarCatalogo() {
    const caja = $('#avisoCatalogo');
    let s;
    try { s = await api('/api/estado'); } catch (e) { return; }
    estado.sesion = s;
    pintarSesion();
    estado.actualizando = !!s.actualizando;
    if (s.actualizando) {
      $('#avisoCatalogoTexto').textContent = 'Actualizando el catálogo…';
      $('#btnActualizarVista').hidden = true;
      caja.hidden = false;
      return;
    }
    if (s.version && estado.version && s.version !== estado.version) {
      await aplicarCambioVersion(s.version);
    } else {
      caja.hidden = true;
    }
  }

  function conectarEventos() {
    if (typeof EventSource === 'undefined') return;
    try {
      const es = new EventSource('/api/eventos');
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.version && estado.version && data.version !== estado.version) {
            aplicarCambioVersion(data.version);
          }
        } catch (e) { /* ignorar */ }
      };
    } catch (e) { /* fallback a sondeo */ }
  }

  /* ------------------------------------------------------------ eventos */
  function conectar() {
    // Fallback de imágenes sin manejadores inline (compatible con CSP estricta)
    document.addEventListener('error', (e) => {
      const el = e.target;
      if (!el || el.tagName !== 'IMG') return;
      if (el.dataset.fallback && el.dataset.fallbackUsado !== '1') {
        el.dataset.fallbackUsado = '1';
        el.src = el.dataset.fallback;
      } else if (el.dataset.fallbackLogo !== '1') {
        el.dataset.fallbackLogo = '1';
        el.src = '/assets/img/logo-libros.png';
      }
    }, true);

    $('#formBuscador').addEventListener('submit', (e) => e.preventDefault());
    let temporizador;
    $('#campoBuscar').addEventListener('input', (e) => {
      const v = e.target.value;
      $('#btnLimpiar').hidden = !v;
      clearTimeout(temporizador);
      temporizador = setTimeout(() => { estado.filtros.texto = v; pintar(true); }, 140);
    });
    $('#btnLimpiar').addEventListener('click', () => {
      $('#campoBuscar').value = '';
      $('#btnLimpiar').hidden = true;
      estado.filtros.texto = '';
      pintar(true);
      $('#campoBuscar').focus();
    });

    $$('.pildora').forEach((p) => p.addEventListener('click', () => {
      $$('.pildora').forEach((x) => x.classList.toggle('activa', x === p));
      estado.filtros.estado = p.dataset.estado;
      pintar(true);
    }));
    $('#selSignatura').addEventListener('change', (e) => { estado.filtros.signatura = e.target.value; pintar(true); });
    $('#selEditorial').addEventListener('change', (e) => { estado.filtros.editorial = e.target.value; pintar(true); });
    $('#selOrden').addEventListener('change', (e) => { estado.filtros.orden = e.target.value; pintar(true); });
    $('#chkPortada').checked = estado.filtros.soloPortada;
    $('#chkSinPortada').checked = estado.filtros.sinPortada;
    $('#chkPortada').addEventListener('change', (e) => {
      estado.filtros.soloPortada = e.target.checked;
      if (e.target.checked) { estado.filtros.sinPortada = false; $('#chkSinPortada').checked = false; }
      pintar(true);
    });
    $('#chkSinPortada').addEventListener('change', (e) => {
      estado.filtros.sinPortada = e.target.checked;
      if (e.target.checked) { estado.filtros.soloPortada = false; $('#chkPortada').checked = false; }
      pintar(true);
    });
    $('#btnMas').addEventListener('click', () => { estado.visibles += LOTE; pintar(false); });
    $('#ultimoLibro').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-id]');
      if (btn) abrirDetalle(btn.dataset.id);
    });

    // Tema claro / oscuro y vista Portadas / Lista
    $('#btnTema').addEventListener('click', () => aplicarTema(estado.tema === 'oscuro' ? 'claro' : 'oscuro'));
    $('#btnVistaRejilla').addEventListener('click', () => aplicarVista('rejilla'));
    $('#btnVistaLista').addEventListener('click', () => aplicarVista('lista'));

    // Instalación de la app web (PWA) en PC y móvil
    let eventoInstalacion = null;
    const btnInstalar = $('#btnInstalar');
    const yaInstalada = () => (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
    const esIOS = /iphone|ipad|ipod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (btnInstalar && !yaInstalada()) {
      if (esIOS) btnInstalar.hidden = false;
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        eventoInstalacion = e;
        if (!yaInstalada()) btnInstalar.hidden = false;
      });
      window.addEventListener('appinstalled', () => {
        eventoInstalacion = null;
        btnInstalar.hidden = true;
        toast('Manantial de Libros instalada');
      });
      btnInstalar.addEventListener('click', async () => {
        if (eventoInstalacion) {
          const ev = eventoInstalacion;
          eventoInstalacion = null;
          btnInstalar.hidden = true;
          ev.prompt();
          try { await ev.userChoice; } catch { /* ignorar */ }
        } else if (esIOS) {
          await confirmarModal({
            titulo: 'Instalar en iPhone o iPad',
            mensaje: 'En Safari, pulsa el botón Compartir (el cuadrado con la flecha hacia arriba) en la barra inferior y elige «Añadir a pantalla de inicio».',
            textoAceptar: 'Entendido',
            soloAviso: true
          });
        }
      });
    }

    // Chips de filtros activos
    $('#chipsFiltros').addEventListener('click', (e) => {
      if (e.target.closest('[data-limpiar-filtros]')) { limpiarFiltros(); return; }
      const chip = e.target.closest('[data-quitar-filtro]');
      if (!chip) return;
      const k = chip.dataset.quitarFiltro;
      if (k === 'texto') { estado.filtros.texto = ''; $('#campoBuscar').value = ''; $('#btnLimpiar').hidden = true; }
      else if (k === 'estado') { estado.filtros.estado = ''; $$('.pildora').forEach((p) => p.classList.toggle('activa', p.dataset.estado === '')); }
      else if (k === 'signatura') { estado.filtros.signatura = ''; $('#selSignatura').value = ''; }
      else if (k === 'editorial') { estado.filtros.editorial = ''; $('#selEditorial').value = ''; }
      else if (k === 'soloPortada') { estado.filtros.soloPortada = false; $('#chkPortada').checked = false; }
      else if (k === 'sinPortada') { estado.filtros.sinPortada = false; $('#chkSinPortada').checked = false; }
      pintar(true);
    });

    // Botón volver arriba
    const btnArriba = $('#btnArriba');
    window.addEventListener('scroll', () => {
      btnArriba.hidden = window.scrollY < 480;
    }, { passive: true });
    btnArriba.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

    // Modal propio de confirmación / contraseña
    $('#btnModalCancelar').addEventListener('click', () => cerrarModal(modalModo === 'prompt' ? null : false));
    $('#btnModalCerrar').addEventListener('click', () => cerrarModal(modalModo === 'prompt' ? null : false));
    $('#panelModal').addEventListener('close', () => {
      if (modalResolver) {
        const res = modalResolver;
        modalResolver = null;
        res(modalModo === 'prompt' ? null : false);
      }
    });
    $('#formModal').addEventListener('submit', (e) => {
      e.preventDefault();
      if (modalModo === 'prompt') {
        const val = $('#modalInput').value;
        if (val.length < modalMinimo) {
          $('#modalError').textContent = 'Debe tener al menos ' + modalMinimo + ' caracteres.';
          $('#modalError').hidden = false;
          $('#modalInput').focus();
          return;
        }
        cerrarModal(val);
      } else {
        cerrarModal(true);
      }
    });

    // Pestañas de Ajustes
    $$('[data-tab-ajustes]').forEach((b) => b.addEventListener('click', () => activarTabAjustes(b.dataset.tabAjustes)));

    // Navegación, copiar enlace y visor de imagen en la ficha
    $('#btnDetalleAnt').addEventListener('click', () => navegarDetalle(-1));
    $('#btnDetalleSig').addEventListener('click', () => navegarDetalle(1));
    $('#btnCopiarEnlace').addEventListener('click', async () => {
      if (!estado.detalleId) return;
      const enlace = location.origin + '/#libro/' + encodeURIComponent(estado.detalleId);
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(enlace);
          toast('Enlace copiado');
        } else {
          toast(enlace);
        }
      } catch {
        toast('No se pudo copiar automáticamente');
      }
    });
    const alternarZoomVisor = () => {
      const lienzo = $('#visorLienzo');
      const zoom = lienzo.classList.toggle('zoom');
      $('#btnVisorZoom').setAttribute('aria-pressed', zoom ? 'true' : 'false');
      $('#btnVisorZoom').textContent = zoom ? 'Ajustar' : 'Ampliar';
    };
    $('#btnVisorZoom').addEventListener('click', alternarZoomVisor);
    $('#visorImg').addEventListener('click', alternarZoomVisor);
    $('#btnVisorCerrar').addEventListener('click', () => $('#panelVisor').close());
    $('#btnVisorAnt').addEventListener('click', () => {
      const l = estado.libros.find((x) => x.id === estado.detalleId);
      const imgs = l ? imagenesDe(l) : [];
      if (imgs.length < 2) return;
      estado.imagenActiva = (estado.imagenActiva - 1 + imgs.length) % imgs.length;
      pintarVisor(); pintarDetalle();
    });
    $('#btnVisorSig').addEventListener('click', () => {
      const l = estado.libros.find((x) => x.id === estado.detalleId);
      const imgs = l ? imagenesDe(l) : [];
      if (imgs.length < 2) return;
      estado.imagenActiva = (estado.imagenActiva + 1) % imgs.length;
      pintarVisor(); pintarDetalle();
    });

    document.addEventListener('click', (e) => {
      const t = e.target.closest('.tarjeta');
      if (t) { abrirDetalle(t.dataset.id); return; }
    });

    $('#btnCerrarDetalle').addEventListener('click', cerrarDetalle);
    $('#panelDetalle').addEventListener('close', () => {
      estado.detalleId = null;
      if (location.hash) history.replaceState(null, '', location.pathname);
    });
    $('#panelDetalle').addEventListener('click', (e) => {
      if (e.target === $('#panelDetalle')) cerrarDetalle();
    });

    // Galería y acciones de la ficha
    $('#detCuerpo').addEventListener('click', async (e) => {
      const l = estado.libros.find((x) => x.id === estado.detalleId);
      if (!l) return;

      const quitar = e.target.closest('[data-quitar]');
      if (quitar) {
        e.preventDefault(); e.stopPropagation();
        const avisoPapelera = estado.sesion.independiente
          ? 'Se quitará «' + quitar.dataset.quitar + '» de la ficha y se moverá a la papelera del servidor. Podrás recuperarla desde el Historial con Deshacer.'
          : 'Se quitará «' + quitar.dataset.quitar + '» de la ficha y se enviará a la papelera de ' + (estado.sesion.proveedor || 'la nube') + '. Podrás recuperarla desde el Historial con Deshacer.';
        const ok = await confirmarModal({
          titulo: 'Quitar imagen',
          mensaje: avisoPapelera,
          textoAceptar: 'Enviar a la papelera',
          peligro: true
        });
        if (!ok) return;
        try {
          await quitarMedia(l.id, quitar.dataset.quitar);
          estado.imagenActiva = 0;
          pintarDetalle(); pintar(false); pintarPortadaDatos();
          toast('Imagen enviada a la papelera');
        } catch (err) { toast(err.message, true); }
        return;
      }

      const mini = e.target.closest('[data-indice]');
      if (mini) { estado.imagenActiva = Number(mini.dataset.indice); pintarDetalle(); return; }

      if (e.target.closest('#detPrincipal.ampliable')) { abrirVisor(); return; }

      const fAutor = e.target.closest('[data-filtrar-autor]');
      if (fAutor) {
        cerrarDetalle();
        limpiarFiltros();
        estado.filtros.texto = fAutor.dataset.filtrarAutor;
        $('#campoBuscar').value = fAutor.dataset.filtrarAutor;
        $('#btnLimpiar').hidden = false;
        pintar(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const fSig = e.target.closest('[data-filtrar-signatura]');
      if (fSig) {
        cerrarDetalle();
        limpiarFiltros();
        estado.filtros.signatura = fSig.dataset.filtrarSignatura;
        $('#selSignatura').value = fSig.dataset.filtrarSignatura;
        pintar(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const fEd = e.target.closest('[data-filtrar-editorial]');
      if (fEd) {
        cerrarDetalle();
        limpiarFiltros();
        estado.filtros.editorial = fEd.dataset.filtrarEditorial;
        $('#selEditorial').value = fEd.dataset.filtrarEditorial;
        pintar(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const fEst = e.target.closest('[data-filtrar-estanteria]');
      if (fEst) {
        const est = fEst.dataset.filtrarEstanteria;
        cerrarDetalle();
        mapaEstado.set(est, true);
        abrirMapa();
        const objetivo = $('#mapaEstantes [data-est="' + CSS.escape(est) + '"]');
        if (objetivo) objetivo.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }

      const botonEstado = e.target.closest('.estados button');
      if (botonEstado) {
        const nuevoEstado = botonEstado.dataset.estado;
        const cambios = { estado: nuevoEstado };
        if (nuevoEstado === 'Donado' && !l.fechaSalida) cambios.fechaSalida = hoyISO();
        botonEstado.disabled = true;
        try {
          await guardarLibro(l.id, cambios);
          pintarDetalle(); pintar(false); pintarPortadaDatos();
          toast('Estado: ' + nuevoEstado);
        } catch (err) {
          toast(err.message, true);
          botonEstado.disabled = false;
        }
        return;
      }

      if (e.target.closest('#btnEditarFicha')) {
        $('#editorFicha').innerHTML = editorFicha(l);
        $('#editorFicha').hidden = false;
        $('#btnEditarFicha').hidden = true;
        return;
      }
      if (e.target.closest('#btnCancelarEdicion')) {
        $('#editorFicha').hidden = true; $('#editorFicha').innerHTML = '';
        $('#btnEditarFicha').hidden = false;
        return;
      }
      const btnEliminar = e.target.closest('#btnEliminarLibro');
      if (btnEliminar) {
        if (!estado.sesion.esAdmin) return;
        const tieneArchivos = Boolean((l.portadas && l.portadas.length) || (l.contraportadas && l.contraportadas.length) || l.infoArchivo);
        const ok = await confirmarModal({
          titulo: 'Eliminar libro del catálogo',
          mensaje: 'Se eliminará «' + l.titulo + '» de la web y de la hoja de cálculo' +
            (tieneArchivos ? ', y sus fotos/documento exclusivos se moverán a la papelera de Drive' : '') +
            '. Podrás recuperarlo desde Historial → Deshacer.',
          textoAceptar: 'Eliminar libro',
          peligro: true
        });
        if (!ok) return;
        btnEliminar.disabled = true;
        try {
          await api('/api/libros/' + encodeURIComponent(l.id), {
            method: 'DELETE',
            headers: { 'If-Match': l._revision || '' }
          });
          cerrarDetalle();
          await cargarLibros();
          if ($('#panelRevision').open) pintarRevision();
          if ($('#panelMapa').open) pintarMapa();
          toast('Libro eliminado');
        } catch (err) {
          toast(err.message, true);
          btnEliminar.disabled = false;
        }
        return;
      }
    });

    // Guardar editor de ficha
    $('#detCuerpo').addEventListener('submit', async (e) => {
      if (e.target.id !== 'formEditar') return;
      e.preventDefault();
      const l = estado.libros.find((x) => x.id === estado.detalleId);
      if (!l) return;
      const boton = e.target.querySelector('button[type="submit"]');
      const datos = new FormData(e.target);
      const campos = {};
      datos.forEach((v, k) => { campos[k] = String(v); });
      for (const k of ['fechaEntrada', 'fechaSalida']) {
        const inp = e.target.querySelector('input[name="' + k + '"]');
        if (inp && campos[k] === (inp.dataset.inicial || '')) delete campos[k];
      }
      if (boton) boton.disabled = true;
      try {
        await guardarLibro(l.id, campos);
        $('#editorFicha').hidden = true; $('#editorFicha').innerHTML = '';
        $('#btnEditarFicha').hidden = false;
        pintarDetalle(); pintar(false); pintarPortadaDatos(); pintarFiltrosCategoria();
        toast('Ficha guardada');
      } catch (err) {
        const err1 = $('#editarError'); err1.textContent = err.message; err1.hidden = false;
        if (boton) boton.disabled = false;
      }
    });

    // Subidas en la ficha
    $('#detCuerpo').addEventListener('change', async (e) => {
      const input = e.target.closest('[data-subir]');
      if (!input || !input.files || !input.files.length) return;
      const l = estado.libros.find((x) => x.id === estado.detalleId);
      if (!l) return;
      const tipo = input.dataset.subir;
      const archivo = input.files[0];
      if (archivo.size > 30 * 1024 * 1024) { toast('El archivo es demasiado grande (máx. 30 MB)', true); input.value = ''; return; }
      toast('Subiendo ' + (tipo === 'info' ? 'documento' : tipo) + '…');
      try {
        await subirArchivo(l.id, tipo, archivo);
        estado.imagenActiva = 0;
        pintarDetalle(); pintar(false); pintarPortadaDatos();
        toast('Listo: ' + (tipo === 'info' ? 'documento actualizado' : tipo + ' actualizada'));
      } catch (err) { toast(err.message, true); }
      input.value = '';
    });

    // Acceso y ajustes
    const resetVerClave = () => {
      const inp = $('#accesoClave');
      const btn = $('#btnVerClave');
      if (!inp || !btn) return;
      inp.type = 'password';
      btn.textContent = 'Mostrar';
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', 'Mostrar contraseña');
    };
    $('#btnVerClave').addEventListener('click', () => {
      const inp = $('#accesoClave');
      const btn = $('#btnVerClave');
      const mostrar = inp.type === 'password';
      inp.type = mostrar ? 'text' : 'password';
      btn.textContent = mostrar ? 'Ocultar' : 'Mostrar';
      btn.setAttribute('aria-pressed', mostrar ? 'true' : 'false');
      btn.setAttribute('aria-label', mostrar ? 'Ocultar contraseña' : 'Mostrar contraseña');
      inp.focus();
    });
    $('#panelAcceso').addEventListener('close', resetVerClave);
    $('#btnAjustes').addEventListener('click', () => { if (estado.sesion.logueado) abrirAjustes('catalogo'); });
    $('#btnAcceso').addEventListener('click', () => {
      if (estado.sesion.logueado) { abrirAjustes('cuenta'); return; }
      $('#accesoError').hidden = true;
      resetVerClave();
      $('#panelAcceso').showModal();
      $('#accesoClave').value = '';
      setTimeout(() => ($('#accesoUsuario').value ? $('#accesoClave') : $('#accesoUsuario')).focus(), 50);
    });
    $('#formAcceso').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#accesoError');
      const boton = e.target.querySelector('button[type="submit"]');
      err.hidden = true;
      if (boton) boton.disabled = true;
      try {
        await api('/api/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usuario: $('#accesoUsuario').value, clave: $('#accesoClave').value })
        });
        $('#panelAcceso').close();
        $('#accesoClave').value = '';
        await cargarSesion();
        await cargarLibros().catch(() => {});
        if (estado.detalleId) pintarDetalle();
        toast('Bienvenido/a, ' + (estado.sesion.usuario || ''));
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
      finally { if (boton) boton.disabled = false; }
    });

    $('#btnSincronizar').addEventListener('click', async () => {
      const boton = $('#btnSincronizar');
      boton.disabled = true;
      try {
        await api('/api/sync', { method: 'POST' });
        await cargarSesion();
        await cargarLibros();
        pintarAjustes();
        cargarSalud();
        toast('Catálogo actualizado');
      } catch (ex) { toast(ex.message, true); }
      finally { boton.disabled = false; }
    });

    $('#btnEmparejar').addEventListener('click', async () => {
      const boton = $('#btnEmparejar');
      const textoOriginal = boton.textContent;
      boton.disabled = true;
      boton.textContent = 'Emparejando…';
      toast('Buscando y emparejando archivos pendientes…');
      try {
        let totalCreados = 0, totalEmparejados = 0, pendientes = 0;
        for (let ronda = 0; ronda < 40; ronda++) {
          const res = await api('/api/emparejar' + (ronda > 0 ? '?continuar=1' : ''), { method: 'POST' });
          totalCreados += res.creados || 0;
          totalEmparejados += res.emparejados || 0;
          pendientes = res.pendientes || 0;
          if (!pendientes || (!res.emparejados && !res.creados && !res.omitidos)) break;
          boton.textContent = 'Emparejando… (' + (totalEmparejados + totalCreados) + ' hechos, quedan ' + pendientes + ')';
        }
        await cargarSesion();
        await cargarLibros();
        pintarAjustes();
        cargarSalud();
        const partes = [];
        if (totalCreados) partes.push(totalCreados + ' libro' + (totalCreados === 1 ? '' : 's') + ' creado' + (totalCreados === 1 ? '' : 's'));
        if (totalEmparejados) partes.push(totalEmparejados + ' libro' + (totalEmparejados === 1 ? '' : 's') + ' emparejado' + (totalEmparejados === 1 ? '' : 's'));
        toast(partes.length
          ? partes.join(' · ') + (pendientes ? ' (' + pendientes + ' pendientes)' : '')
          : 'No había archivos pendientes de emparejar o crear automáticamente');
      } catch (ex) { toast(ex.message, true); }
      finally { boton.disabled = false; boton.textContent = textoOriginal; }
    });

    $('#formOrigen').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!origenActual || !origenActual.editable) return;
      const boton = $('#btnGuardarOrigen');
      const err = $('#origenError');
      const est = $('#origenEstado');
      err.hidden = true;
      est.hidden = false;
      est.textContent = 'Comprobando acceso a la hoja y la carpeta…';
      boton.disabled = true;
      const payload = origenActual.tipo === 'google'
        ? {
            sheetId: $('#origenSheetId').value.trim(),
            folderId: $('#origenFolderId').value.trim(),
            sheetName: $('#origenSheetName').value.trim() || 'Catalogo'
          }
        : {
            driveId: $('#origenDriveId').value.trim(),
            excelId: $('#origenSheetId').value.trim(),
            folderId: $('#origenFolderId').value.trim(),
            sheetName: $('#origenSheetName').value.trim() || 'Catalogo'
          };
      try {
        const data = await api('/api/origen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        pintarOrigen(data.origen);
        est.hidden = false;
        est.textContent = '✓ Conectado: ' + data.libros.toLocaleString('es-ES') + ' libros y ' + data.archivos.toLocaleString('es-ES') + ' archivos.';
        await cargarSesion();
        await cargarLibros();
        pintarAjustes();
        cargarSalud();
        toast('Enlaces actualizados');
      } catch (ex) {
        est.hidden = true;
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        boton.disabled = false;
      }
    });

    $('#formImportar').addEventListener('submit', async (e) => {
      e.preventDefault();
      const boton = $('#btnImportarExcel');
      boton.disabled = true;
      try {
        const data = await api('/api/importar', { method: 'POST', body: new FormData(e.target) });
        e.target.reset();
        await cargarSesion();
        await cargarLibros();
        pintarAjustes();
        cargarSalud();
        toast(data.total + ' libros importados');
      } catch (ex) { toast(ex.message, true); }
      finally { pintarAjustes(); }
    });

    $('#formArchivos').addEventListener('submit', async (e) => {
      e.preventDefault();
      const boton = $('#btnSubirLote');
      boton.disabled = true;
      try {
        const data = await api('/api/archivos', { method: 'POST', body: new FormData(e.target) });
        const pre = $('#informeArchivos');
        pre.hidden = false;
        pre.textContent = data.subidos + ' archivo(s) subido(s) · ' + data.asociados + ' asociado(s)' +
          (data.creados ? ' · ' + data.creados + ' libro(s) creado(s)' : '') + '.' +
          (data.avisos && data.avisos.length ? '\n' + data.avisos.join('\n') : '');
        e.target.reset();
        await cargarLibros();
        cargarSalud();
        toast('Archivos procesados (' + data.subidos + ' subidos' + (data.creados ? ', ' + data.creados + ' creado(s)' : '') + ')');
      } catch (ex) { toast(ex.message, true); }
      finally { boton.disabled = false; }
    });

    $('#btnSaludRefrescar').addEventListener('click', cargarSalud);
    $('#btnActividadRefrescar').addEventListener('click', cargarActividad);
    $('#btnActividadCsv').addEventListener('click', descargarActividadCsv);
    const abrirDesdeMiActividad = (e) => {
      const el = e.target.closest('[data-id]');
      if (!el) return;
      $('#panelAjustes').close();
      abrirDetalle(el.dataset.id);
    };
    $('#miActividadMetricas').addEventListener('click', abrirDesdeMiActividad);
    $('#miActividadLista').addEventListener('click', abrirDesdeMiActividad);
    $('#btnVerMiHistorial').addEventListener('click', async () => {
      const yo = estado.sesion.usuario || '';
      $('#panelAjustes').close();
      await abrirHistorial();
      const sel = $('#historialUsuario');
      if (sel && yo && Array.from(sel.options).some((o) => o.value === yo)) {
        sel.value = yo;
        pintarHistorial();
      }
    });

    $$('[data-ver-clave]').forEach((btn) => btn.addEventListener('click', () => {
      const inp = $('#' + btn.dataset.verClave);
      if (!inp) return;
      const mostrar = inp.type === 'password';
      inp.type = mostrar ? 'text' : 'password';
      btn.textContent = mostrar ? 'Ocultar' : 'Mostrar';
      btn.setAttribute('aria-pressed', mostrar ? 'true' : 'false');
      btn.setAttribute('aria-label', mostrar ? 'Ocultar contraseña' : 'Mostrar contraseña');
      inp.focus();
    }));

    $('#panelAjustes').addEventListener('close', () => {
      $('#formNuevoUsuario').reset();
      $('#formMiClave').reset();
      resetClavesAjustes();
    });

    $('#formNuevoUsuario').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#usuariosError');
      const boton = $('#btnCrearSocio');
      err.hidden = true;
      boton.disabled = true;
      try {
        const data = await api('/api/usuarios', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            usuario: $('#nuevoSocioUsuario').value.trim(),
            nombre: $('#nuevoSocioNombre').value.trim(),
            clave: $('#nuevoSocioClave').value
          })
        });
        pintarUsuarios(data.usuarios);
        cargarActividad();
        e.target.reset();
        resetClavesAjustes();
        toast('Socio añadido');
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        boton.disabled = false;
      }
    });

    $('#listaUsuarios').addEventListener('click', async (e) => {
      const btnClave = e.target.closest('[data-clave-usuario]');
      if (btnClave) {
        const u = btnClave.dataset.claveUsuario;
        const nueva = await pedirClaveModal({
          titulo: 'Cambiar contraseña de «' + u + '»',
          mensaje: 'Introduce la nueva contraseña para este socio. Sus sesiones abiertas se cerrarán al guardarla.',
          minimo: 8
        });
        if (nueva === null) return;
        btnClave.disabled = true;
        try {
          const data = await api('/api/usuarios/' + encodeURIComponent(u), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clave: nueva })
          });
          pintarUsuarios(data.usuarios);
          toast('Contraseña actualizada para ' + u);
        } catch (ex) {
          toast(ex.message, true);
          btnClave.disabled = false;
        }
        return;
      }
      const btnBorrar = e.target.closest('[data-borrar-usuario]');
      if (btnBorrar) {
        const u = btnBorrar.dataset.borrarUsuario;
        const ok = await confirmarModal({
          titulo: 'Eliminar socio',
          mensaje: '¿Eliminar el acceso del socio «' + u + '»? Se cerrará su sesión de inmediato.',
          textoAceptar: 'Eliminar socio',
          peligro: true
        });
        if (!ok) return;
        btnBorrar.disabled = true;
        try {
          const data = await api('/api/usuarios/' + encodeURIComponent(u), { method: 'DELETE' });
          pintarUsuarios(data.usuarios);
          cargarActividad();
          toast('Socio eliminado');
        } catch (ex) {
          toast(ex.message, true);
          btnBorrar.disabled = false;
        }
      }
    });

    $('#formMiClave').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#miClaveError');
      const est = $('#miClaveEstado');
      const boton = $('#btnGuardarMiClave');
      err.hidden = true;
      est.hidden = true;
      boton.disabled = true;
      try {
        await api('/api/mi-clave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actual: $('#miClaveActual').value,
            nueva: $('#miClaveNueva').value
          })
        });
        e.target.reset();
        resetClavesAjustes();
        est.textContent = '✓ Contraseña actualizada.';
        est.hidden = false;
        toast('Contraseña actualizada');
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        boton.disabled = false;
      }
    });

    $('#btnSalir').addEventListener('click', async () => {
      try {
        await api('/api/logout', { method: 'POST' });
        $('#listaUsuarios').innerHTML = '';
        $('#actividadTabla').innerHTML = '';
        $('#panelAjustes').close();
        await cargarSesion();
        await cargarLibros().catch(() => {});
        if (estado.detalleId) pintarDetalle();
        toast('Sesión cerrada');
      } catch (ex) { toast(ex.message, true); }
    });

    // Historial de cambios
    $('#btnHistorial').addEventListener('click', abrirHistorial);
    const btnGuia = $('#btnGuia');
    if (btnGuia) btnGuia.addEventListener('click', () => {
      const p = $('#panelGuia');
      if (p && !p.open) p.showModal();
    });
    $('#historialBuscar').addEventListener('input', pintarHistorial);
    $('#historialUsuario').addEventListener('change', pintarHistorial);
    $('#historialPeriodos').addEventListener('click', (e) => {
      const b = e.target.closest('[data-periodo]');
      if (!b) return;
      estado.historialPeriodo = b.dataset.periodo;
      pintarHistorial();
    });
    $('#historialKpis').addEventListener('click', (e) => {
      const b = e.target.closest('[data-serie]');
      if (!b) return;
      const clave = b.dataset.serie;
      const ocultas = estado.historialSeriesOcultas || {};
      const nuevas = { ...ocultas, [clave]: !ocultas[clave] };
      const quedaAlguna = SERIES_HISTORIAL.some((s) => !nuevas[s.clave]);
      estado.historialSeriesOcultas = quedaAlguna ? nuevas : {};
      pintarHistorial();
    });
    const activarColumnaHistorial = (e) => {
      const hit = e.target.closest('.hg-hit[data-idx]');
      if (hit) pintarDetalleCuboHistorial(Number(hit.dataset.idx));
    };
    $('#historialSvgWrap').addEventListener('mouseover', activarColumnaHistorial);
    $('#historialSvgWrap').addEventListener('focusin', activarColumnaHistorial);
    $('#historialSvgWrap').addEventListener('click', activarColumnaHistorial);
    $('#historialLista').addEventListener('click', async (e) => {
      const boton = e.target.closest('[data-deshacer]');
      if (boton) {
        e.stopPropagation();
        const ok = await confirmarModal({
          titulo: 'Deshacer cambio',
          mensaje: 'Se restaurará el valor anterior de este libro (y su archivo en la papelera si correspondía).',
          textoAceptar: 'Deshacer cambio'
        });
        if (!ok) return;
        boton.disabled = true;
        try {
          await api('/api/historial/deshacer', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: boton.dataset.deshacer })
          });
          toast('Cambio deshecho');
          await cargarLibros();
          await abrirHistorial();
        } catch (err) { toast(err.message, true); boton.disabled = false; }
        return;
      }
      const fila = e.target.closest('[data-id]');
      if (fila) abrirDetalle(fila.dataset.id);
    });

    // Mapa de estanterías
    $('#btnMapa').addEventListener('click', abrirMapa);
    $('#mapaBuscar').addEventListener('input', pintarMapa);
    $('#btnMapaTodo').addEventListener('click', mapaTodo);
    $('#mapaEstantes').addEventListener('click', (e) => {
      const b = e.target.closest('.mapa-libro');
      if (b) abrirDetalle(b.dataset.id);
    });

    // Revisión del catálogo
    $('#btnRevision').addEventListener('click', abrirRevision);
    $('#revisionGrupos').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-grupo]');
      if (!b) return;
      revisionGrupo = b.dataset.grupo;
      $('#revisionBuscar').value = '';
      pintarRevision();
    });
    $('#revisionBuscar').addEventListener('input', () => pintarRevision());
    $('#revisionEstado').addEventListener('change', () => pintarRevision());
    $('#revisionEstanteria').addEventListener('change', () => pintarRevision());
    $('#revisionLista').addEventListener('click', (e) => {
      const fila = e.target.closest('[data-id]');
      if (fila) abrirDetalle(fila.dataset.id);
    });
    $('#diagnosticoLista').addEventListener('click', (e) => {
      const btnAsignar = e.target.closest('[data-asignar-archivo]');
      if (btnAsignar) { abrirAsignar(btnAsignar.dataset.asignarArchivo); return; }
      const fila = e.target.closest('[data-id]');
      if (fila) abrirDetalle(fila.dataset.id);
    });
    $('#asignarBuscar').addEventListener('input', pintarAsignarResultados);
    $('#asignarResultados').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-asignar-libro]');
      if (!btn || !archivoPorAsignar) return;
      const libro = estado.libros.find((x) => x.id === btn.dataset.asignarLibro);
      if (!libro) return;
      const err = $('#asignarError');
      err.hidden = true;
      btn.disabled = true;
      try {
        const res = await api('/api/libros/' + encodeURIComponent(libro.id) + '/asignar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'If-Match': libro._revision || '' },
          body: JSON.stringify({ archivo: archivoPorAsignar, tipo: $('#asignarTipo').value })
        });
        actualizarLibroLocal(res.libro);
        $('#panelAsignar').close();
        pintar(false); pintarPortadaDatos();
        if ($('#panelRevision').open) {
          try { estado.diagnostico = await api('/api/diagnostico'); } catch { /* nada */ }
          pintarRevision();
        }
        toast('Archivo asignado a «' + res.libro.titulo + '»');
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
        btn.disabled = false;
      }
    });
    $('#btnRevisionCsv').addEventListener('click', descargarRevisionCsv);
    $('#btnRevisionCerrar').addEventListener('click', () => $('#panelRevision').close());

    // Aviso de actualización
    $('#btnActualizarVista').addEventListener('click', async () => {
      const boton = $('#btnActualizarVista');
      boton.disabled = true;
      try {
        await cargarLibros();
        toast('Catálogo actualizado');
      } catch (ex) { toast(ex.message, true); }
      boton.disabled = false;
      revisarCatalogo();
    });

    setInterval(revisarCatalogo, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) revisarCatalogo(); });

    // Libro nuevo
    const previasNuevo = {};
    const actualizarPreviaNuevo = (inputId) => {
      const inp = $('#' + inputId);
      const sufijo = inputId === 'nuevoPortada' ? 'Portada' : 'Contraportada';
      const caja = $('#previa' + sufijo);
      const imgEl = $('#previa' + sufijo + 'Img');
      const nomEl = $('#previa' + sufijo + 'Nombre');
      if (previasNuevo[inputId]) { URL.revokeObjectURL(previasNuevo[inputId]); delete previasNuevo[inputId]; }
      const f = inp && inp.files && inp.files[0];
      if (!f) { caja.hidden = true; imgEl.removeAttribute('src'); nomEl.textContent = ''; return; }
      const url = URL.createObjectURL(f);
      previasNuevo[inputId] = url;
      imgEl.src = url;
      nomEl.textContent = f.name;
      caja.hidden = false;
    };
    const limpiarPreviasNuevo = () => {
      ['nuevoPortada', 'nuevoContraportada'].forEach((id) => {
        const inp = $('#' + id);
        if (inp) inp.value = '';
        actualizarPreviaNuevo(id);
      });
    };
    $('#nuevoPortada').addEventListener('change', () => actualizarPreviaNuevo('nuevoPortada'));
    $('#nuevoContraportada').addEventListener('change', () => actualizarPreviaNuevo('nuevoContraportada'));
    $$('[data-limpiar-foto]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.limpiarFoto;
      const inp = $('#' + id);
      if (inp) inp.value = '';
      actualizarPreviaNuevo(id);
    }));
    let tempDupNuevo;
    const comprobarDuplicadoNuevo = () => {
      const box = $('#nuevoDuplicado');
      if (!box) return;
      const clave = claveTitulo($('#nuevoTitulo').value);
      if (!clave || clave.length < 2) { box.hidden = true; box.textContent = ''; return; }
      const iguales = estado.libros.filter((l) => claveTitulo(l.titulo) === clave);
      if (!iguales.length) { box.hidden = true; box.textContent = ''; return; }
      const resumen = iguales.slice(0, 3).map((l) => {
        const partes = [
          tieneEstanteria(l) ? ubicacion(l).replace('Estantería ', 'Est. ') : '',
          l.estado || 'Sin estado',
          l.fechaEntrada ? 'entrada ' + l.fechaEntrada : ''
        ].filter(Boolean).join(' · ');
        return '«' + l.titulo + '» (' + partes + ')';
      }).join('; ');
      box.textContent = 'Ya hay ' + iguales.length + (iguales.length === 1 ? ' ejemplar' : ' ejemplares') +
        ' con este título: ' + resumen + (iguales.length > 3 ? '…' : '') +
        '. Si es otro ejemplar, puedes guardarlo igualmente.';
      box.hidden = false;
    };
    $('#nuevoTitulo').addEventListener('input', () => {
      clearTimeout(tempDupNuevo);
      tempDupNuevo = setTimeout(comprobarDuplicadoNuevo, 150);
    });
    $('#panelNuevo').addEventListener('close', () => {
      limpiarPreviasNuevo();
      $('#nuevoDuplicado').hidden = true;
    });

    $('#btnNuevoLibro').addEventListener('click', () => {
      $('#formNuevo').reset();
      limpiarPreviasNuevo();
      $('#nuevoError').hidden = true;
      $('#nuevoDuplicado').hidden = true;
      $('#nuevoEntrada').value = hoyISO();
      $('#campoNuevoSalida').hidden = true;
      $('#panelNuevo').showModal();
      setTimeout(() => $('#nuevoTitulo').focus(), 50);
    });
    $('#nuevoEstado').addEventListener('change', () => {
      const donado = $('#nuevoEstado').value === 'Donado';
      $('#campoNuevoSalida').hidden = !donado;
      if (donado && !$('#nuevoSalida').value) $('#nuevoSalida').value = hoyISO();
    });
    $('#formNuevo').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#nuevoError');
      const boton = $('#btnGuardarNuevo');
      const fPortada = $('#nuevoPortada').files && $('#nuevoPortada').files[0];
      const fContra = $('#nuevoContraportada').files && $('#nuevoContraportada').files[0];
      if ((fPortada && fPortada.size > 30 * 1024 * 1024) || (fContra && fContra.size > 30 * 1024 * 1024)) {
        err.textContent = 'Cada imagen debe pesar como máximo 30 MB.';
        err.hidden = false;
        return;
      }
      err.hidden = true;
      boton.disabled = true;
      boton.textContent = 'Guardando libro…';
      const campos = {
        titulo: $('#nuevoTitulo').value, autor: $('#nuevoAutor').value, editorial: $('#nuevoEditorial').value,
        signatura: $('#nuevoSignatura').value, estanteria: $('#nuevoEstanteria').value, balda: $('#nuevoBalda').value,
        estado: $('#nuevoEstado').value, paginas: $('#nuevoPaginas').value,
        sinopsis: $('#nuevoSinopsis').value, observaciones: $('#nuevoObservaciones').value,
        fechaEntrada: $('#nuevoEntrada').value, fechaSalida: $('#nuevoSalida').value
      };
      try {
        const res = await api('/api/libros', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(campos) });
        actualizarLibroLocal(res.libro);
        const fallosFoto = [];
        if (fPortada) {
          boton.textContent = 'Subiendo portada…';
          try { await subirArchivo(res.libro.id, 'portada', fPortada); }
          catch (ex) { fallosFoto.push('portada: ' + ex.message); }
        }
        if (fContra) {
          boton.textContent = 'Subiendo contraportada…';
          try { await subirArchivo(res.libro.id, 'contraportada', fContra); }
          catch (ex) { fallosFoto.push('contraportada: ' + ex.message); }
        }
        $('#panelNuevo').close();
        e.target.reset();
        limpiarPreviasNuevo();
        pintar(false); pintarPortadaDatos(); pintarFiltrosCategoria();
        if (fallosFoto.length) toast('Libro añadido, pero falló alguna foto (' + fallosFoto.join('; ') + ')', true);
        else toast(fPortada || fContra ? 'Libro y fotos añadidos' : 'Libro añadido');
        abrirDetalle(res.libro.id);
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
      finally {
        boton.disabled = false;
        boton.textContent = 'Guardar libro';
      }
    });

    // Menú de la cabecera en móvil
    (function () {
      const cabecera = $('.cabecera');
      const boton = $('#btnMenu');
      const nav = $('#cabeceraAcciones');
      if (!cabecera || !boton || !nav) return;
      const cerrarMenu = () => { cabecera.classList.remove('menu-abierto'); boton.setAttribute('aria-expanded', 'false'); };
      boton.addEventListener('click', (e) => {
        e.stopPropagation();
        const abierto = cabecera.classList.toggle('menu-abierto');
        boton.setAttribute('aria-expanded', abierto ? 'true' : 'false');
      });
      nav.addEventListener('click', (e) => { if (e.target.closest('.boton')) cerrarMenu(); });
      document.addEventListener('click', (e) => {
        if (!cabecera.classList.contains('menu-abierto')) return;
        if (e.target.closest('#cabeceraAcciones') || e.target.closest('#btnMenu')) return;
        cerrarMenu();
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarMenu(); });
      window.addEventListener('resize', () => {
        if (window.getComputedStyle(boton).display === 'none') cerrarMenu();
      });
    })();

    $$('[data-cerrar]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
    $$('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('#panelDetalle').open && !$('#panelVisor').open && !$('#panelModal').open) cerrarDetalle();
      const tag = document.activeElement ? document.activeElement.tagName : '';
      const enCampo = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (!enCampo && $('#panelVisor').open) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); $('#btnVisorAnt').click(); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); $('#btnVisorSig').click(); return; }
      }
      if (!enCampo && $('#panelDetalle').open && !$('#panelVisor').open && !$('#panelModal').open) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); navegarDetalle(-1); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); navegarDetalle(1); return; }
      }
      const hayDialogo = !!document.querySelector('dialog[open]');
      if (e.key === '/' && !enCampo && !hayDialogo) { e.preventDefault(); $('#campoBuscar').focus(); }
    });
    window.addEventListener('hashchange', () => {
      const m = /^#libro\/(.+)$/.exec(location.hash);
      if (m) abrirDetalle(decodeURIComponent(m[1]));
    });
  }

  /* ------------------------------------------------------------ inicio */
  (async function iniciar() {
    aplicarTema(estado.tema);
    aplicarVista(estado.vista);
    pintarEsqueletos();
    conectar();
    await cargarSesion();
    try { await cargarLibros(); } catch (e) { toast('No se pudo cargar el catálogo: ' + e.message, true); }
    conectarEventos();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    const m = /^#libro\/(.+)$/.exec(location.hash);
    if (m) abrirDetalle(decodeURIComponent(m[1]));
  })();
})();
