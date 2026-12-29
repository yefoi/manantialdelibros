'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os');const path = require('node:path');
const { Catalogo }=require('../catalogo.cjs'); const { Independiente }=require('../proveedores.cjs'); const { revision, cleanBook, docxFields, buildDocx }=require('../modelo.cjs');
function fixture(t,provider){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'manantial-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return new Catalogo(provider||new Independiente(dir),dir,'test');}
test('Las fichas y el historial sobreviven al reinicio',async t=>{const c=fixture(t);await c.sync();const b=await c.add({titulo:'Libro',estado:'Disponible'});await c.patch(b.id,{estado:'Prestado'},b._revision);const next=new Catalogo(new Independiente(c.dataDir),c.dataDir,'test');assert.equal(next.state.libros[0].estado,'Prestado');assert.equal(next.state.historial.length,2);});
test('Una edición obsoleta no pisa cambios posteriores y puede deshacerse',async t=>{const c=fixture(t);const b=await c.add({titulo:'Libro'});await c.patch(b.id,{estado:'Prestado'},b._revision);await assert.rejects(c.patch(b.id,{estado:'Donado'},b._revision),e=>e.status===409);const h=c.state.historial[0];await c.undo(h.id);assert.equal(c.get(b.id).estado,'Disponible');});
test('Deshacer no revierte un campo ajeno editado desde la hoja',async t=>{
  const original={...cleanBook({titulo:'Libro',autor:'Antes',estado:'Disponible'}),id:'uno'};
  const provider={name:'Test',listMedia:async()=>[],listBooks:async()=>[original],patch:async(id,patch)=>({...original,autor:'Desde Excel',...patch})};const c=fixture(t,provider);await c.sync();await c.patch('uno',{estado:'Prestado'},revision(original));const h=c.state.historial[0];assert.equal(h.antes.autor,'Desde Excel');assert.equal(h.despues.autor,'Desde Excel');
});
test('Un error de sincronización conserva el último catálogo válido',async t=>{let fail=false;const b={...cleanBook({titulo:'Libro'}),id:'uno'};const c=fixture(t,{name:'Test',listMedia:async()=>[],listBooks:async()=>{if(fail)throw new Error('Sin conexión');return[b];}});await c.sync();fail=true;await assert.rejects(c.sync(),/Sin conexión/);assert.equal(c.get('uno').titulo,'Libro');assert.match(c.lastError,/conexión/);});
test('Un volumen no se reutiliza silenciosamente para otra fuente',async t=>{const c=fixture(t);await c.sync();assert.throws(()=>new Catalogo(c.provider,c.dataDir,'otra'),/otra alternativa/);});
test('Empareja automáticamente fotos de Drive en filas añadidas solo con A:K sin volver a añadir fotos quitadas',async t=>{
  let patched=null;
  const libro={...cleanBook({titulo:'El libro nuevo',estado:'Disponible'}),id:'n1',fila:2};
  const provider={
    name:'Google Sheets + Drive',
    listMedia:async()=>[{id:'f1',name:'libro nuevo, el 01.jpg',size:123,tag:'t1'},{id:'f2',name:'libro nuevo, el 02.jpg',size:124,tag:'t2'}],
    listBooks:async()=>[patched?{...libro,...patched}:libro],
    patch:async(id,patch)=>{patched={...(patched||{}),...patch};return{...libro,...patched};}
  };
  const c=fixture(t,provider);await c.sync();
  assert.deepEqual(c.get('n1').portadas,['libro nuevo, el 01.jpg']);
  assert.deepEqual(c.get('n1').contraportadas,['libro nuevo, el 02.jpg']);
  await c.removeMedia('n1','libro nuevo, el 01.jpg',revision(c.get('n1')));
  await c.sync();
  assert.deepEqual(c.get('n1').portadas,[]);
});
test('La caché de disco respeta el tope máximo en bytes borrando los archivos más antiguos',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'manantial-cache-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const files={ 'a.jpg': Buffer.alloc(700, 1), 'b.jpg': Buffer.alloc(700, 2), 'c.jpg': Buffer.alloc(700, 3) };
  const books=Object.keys(files).map((n,i)=>({...cleanBook({titulo:'L'+i,portadas:[n]}),id:'id'+i}));
  const provider={
    name:'Test',
    listMedia:async()=>Object.entries(files).map(([name,buf])=>({id:name,name,size:buf.length,tag:'t'})),
    listBooks:async()=>books,
    download:async f=>files[f.name]
  };
  const c=new Catalogo(provider,dir,'cache-test',{cacheMaxBytes:1500,diskLimitMb:1024});
  await c.sync();
  await c.media('a.jpg',false);
  const cacheDir=path.join(dir,'cache');
  const first=fs.readdirSync(cacheDir)[0];
  fs.utimesSync(path.join(cacheDir,first),new Date(Date.now()-60000),new Date(Date.now()-60000));
  await c.media('b.jpg',false);
  await c.media('c.jpg',false);
  const total=fs.readdirSync(cacheDir).reduce((s,n)=>s+fs.statSync(path.join(cacheDir,n)).size,0);
  assert.ok(total<=1500,'total caché '+total+' debe ser <= 1500');
  assert.ok(!fs.existsSync(path.join(cacheDir,first)),'el archivo más antiguo debe haberse purgado');
  const s=c.salud(new Date().toISOString());
  assert.equal(s.tamanos.cacheLimite,1500);
  assert.equal(s.tamanos.limite,1024*1024*1024);
});
test('Crea y actualiza el .docx en la carpeta al añadir, editar y deshacer una ficha',async t=>{
  const c=fixture(t);await c.sync();
  const added=await c.add({titulo:'El viaje',autor:'Ana',editorial:'Alba',paginas:'120',sinopsis:'Primera versión.'});
  assert.equal(added.infoArchivo,'viaje, el 03.docx');
  const f1=await c.media(added.infoArchivo,false);
  const d1=await docxFields(f1);
  assert.equal(d1.titulo,'El viaje');assert.equal(d1.paginas,'120');assert.equal(d1.sinopsis,'Primera versión.');
  const edited=await c.patch(added.id,{paginas:'140',sinopsis:'Segunda versión actualizada.'},added._revision);
  const f2=await c.media(edited.infoArchivo,false);
  const d2=await docxFields(f2);
  assert.equal(d2.paginas,'140');assert.equal(d2.sinopsis,'Segunda versión actualizada.');
  const histId=c.state.historial[0].id;
  const undone=await c.undo(histId);
  const f3=await c.media(undone.infoArchivo,false);
  const d3=await docxFields(f3);
  assert.equal(d3.paginas,'120');assert.equal(d3.sinopsis,'Primera versión.');
});
test('Emparejado masivo procesa más de 10 libros y la asignación manual enlaza archivos sin asignar',async t=>{
  const books=Array.from({length:15},(_,i)=>({...cleanBook({titulo:'Libro numero '+(i+1)}),id:'b'+(i+1),fila:i+2}));
  const docBuf=await buildDocx({titulo:'Libro numero 1',autor:'Autora',paginas:'250',editorial:'Alba',sinopsis:'Sinopsis asignada manualmente.'});
  const mediaFiles=[
    ...books.map((b,i)=>({id:'f'+(i+1),name:'libro numero '+(i+1)+' 01.jpg',size:50,tag:'t'})),
    {id:'extra-doc',name:'archivo con errata 03.docx',size:docBuf.length,tag:'td'}
  ];
  const provider={
    name:'Google Sheets + Drive',
    listMedia:async()=>mediaFiles,
    listBooks:async()=>books.map(b=>({...b})),
    download:async f=>f.id==='extra-doc'?docBuf:Buffer.from('img'),
    patch:async(id,patch)=>{const idx=books.findIndex(x=>x.id===id);books[idx]={...books[idx],...patch};return{...books[idx]};}
  };
  const c=fixture(t,provider);
  const res=await c.linkPending();
  assert.equal(res.emparejados,15);assert.equal(res.pendientes,0);
  assert.ok(c.state.libros.every(b=>b.portadas.length===1));
  const diagBefore=c.diagnostico();
  assert.ok(diagBefore.avisos.some(a=>a.items.some(it=>it.archivo==='archivo con errata 03.docx')));
  const b1=c.get('b1');
  const assigned=await c.assignMedia('b1','archivo con errata 03.docx','info',revision(b1),'Antonio');
  assert.equal(assigned.infoArchivo,'archivo con errata 03.docx');
  assert.equal(assigned.paginas,'250');assert.equal(assigned.sinopsis,'Sinopsis asignada manualmente.');
});
test('Las fotos subidas desde la web usan el convenio oficial 01/02 y añaden letra en colisiones',async t=>{
  const sharp=require('sharp');
  const img=await sharp({create:{width:20,height:30,channels:3,background:'#4c6e87'}}).jpeg().toBuffer();
  const c=fixture(t);await c.sync();
  const b1=await c.add({titulo:'El bosque animado',autor:'Wenceslao Fernández Flórez'});
  const u1=await c.upload(b1.id,'portada',img,'.jpg',b1._revision);
  assert.deepEqual(u1.portadas,['bosque animado, el 01.jpg']);
  const u2=await c.upload(b1.id,'contraportada',img,'.jpg',u1._revision);
  assert.deepEqual(u2.contraportadas,['bosque animado, el 02.jpg']);
  const u3=await c.upload(b1.id,'portada',img,'.jpg',u2._revision);
  assert.deepEqual(u3.portadas,['bosque animado, el 01a.jpg']);
});
test('Crea libros en web y hoja automáticamente desde Drive cuando existe 03.docx (con o sin portadas) e ignora fotos sin docx',async t=>{
  const sheetBooks=[];
  const docEscapa=await buildDocx({titulo:'¡Escapa, Cris!',autor:'Autora Prueba',paginas:'180',editorial:'SM',sinopsis:'Aventura escolar.'});
  const docDios=await buildDocx({autor:'Arundhati Roy',paginas:'384',editorial:'Anagrama',sinopsis:'Novela en Kerala.'});
  const docSolo=await buildDocx({titulo:'Solo documento',autor:'Escritor',paginas:'90',editorial:'Alba',sinopsis:'Sin portadas.'});
  const buffers={
    '¡escapa,Cris! 03.docx':docEscapa,
    'Dios de las pequeñas cosas,El 03.docx':docDios,
    'solo documento 03.docx':docSolo
  };
  const mediaFiles=[
    {id:'f1',name:'¡escapa, Cris! 01.jpg',size:100,tag:'t1'},
    {id:'f2',name:'¡escapa, Cris! 02.jpg',size:101,tag:'t2'},
    {id:'f3',name:'¡escapa,Cris! 03.docx',size:docEscapa.length,tag:'t3'},
    {id:'f4',name:'Dios de las pequeñas cosas,El 01.jpg',size:102,tag:'t4'},
    {id:'f5',name:'Dios de las pequeñas cosas,El 02.jpg',size:103,tag:'t5'},
    {id:'f6',name:'Dios de las pequeñas cosas,El 03.docx',size:docDios.length,tag:'t6'},
    {id:'f7',name:'solo documento 03.docx',size:docSolo.length,tag:'t7'},
    {id:'f8',name:'sin ficha 01.jpg',size:104,tag:'t8'},
    {id:'f9',name:'sin ficha 02.jpg',size:105,tag:'t9'}
  ];
  const provider={
    name:'Google Sheets + Drive',
    listMedia:async()=>mediaFiles,
    listBooks:async()=>sheetBooks.map(b=>({...b})),
    download:async f=>buffers[f.name]||Buffer.from('img'),
    add:async b=>{sheetBooks.push({...b,fila:sheetBooks.length+2});return b;},
    patch:async(id,patch)=>{const i=sheetBooks.findIndex(x=>x.id===id);sheetBooks[i]={...sheetBooks[i],...patch};return{...sheetBooks[i]};}
  };
  const c=fixture(t,provider);
  await c.sync();
  assert.equal(sheetBooks.length,3,'debe añadir los 3 libros con .docx a la hoja');
  assert.equal(c.state.libros.length,3,'debe mostrar los 3 libros en la web');
  const escapa=c.state.libros.find(b=>b.titulo==='¡Escapa, Cris!');
  assert.ok(escapa);
  assert.equal(escapa.estado,'Disponible');
  assert.equal(escapa.autor,'Autora Prueba');
  assert.equal(escapa.editorial,'SM');
  assert.equal(escapa.paginas,'180');
  assert.equal(escapa.sinopsis,'Aventura escolar.');
  assert.deepEqual(escapa.portadas,['¡escapa, Cris! 01.jpg']);
  assert.deepEqual(escapa.contraportadas,['¡escapa, Cris! 02.jpg']);
  assert.equal(escapa.infoArchivo,'¡escapa,Cris! 03.docx');
  const dios=c.state.libros.find(b=>b.infoArchivo==='Dios de las pequeñas cosas,El 03.docx');
  assert.ok(dios);
  assert.equal(dios.titulo,'El Dios de las pequeñas cosas');
  assert.equal(dios.estado,'Disponible');
  assert.equal(dios.autor,'Arundhati Roy');
  assert.deepEqual(dios.portadas,['Dios de las pequeñas cosas,El 01.jpg']);
  assert.deepEqual(dios.contraportadas,['Dios de las pequeñas cosas,El 02.jpg']);
  const solo=c.state.libros.find(b=>b.titulo==='Solo documento');
  assert.ok(solo);
  assert.equal(solo.estado,'Disponible');
  assert.deepEqual(solo.portadas,[]);
  assert.equal(solo.infoArchivo,'solo documento 03.docx');
  // No debe duplicar en sincronizaciones posteriores ni crear libro para fotos sin .docx
  await c.sync();
  assert.equal(sheetBooks.length,3);
  assert.equal(c.state.libros.length,3);
  // Si se quita el .docx manualmente (sin poder borrarlo en Drive), no debe recrear un libro fantasma
  await c.removeMedia(solo.id,'solo documento 03.docx',revision(c.get(solo.id)));
  await c.sync();
  assert.equal(sheetBooks.length,3);
});
test('Subida por lotes crea libro en web y hoja al subir portada, contraportada y 03.docx (o al añadir 03.docx después)',async t=>{
  const sheetBooks=[];
  const stored=new Map();
  const provider={
    name:'Google Sheets + Drive',
    listMedia:async()=>[...stored.values()].map(x=>({id:x.name,name:x.name,size:x.buffer.length,tag:'t'})),
    listBooks:async()=>sheetBooks.map(b=>({...b})),
    upload:async(name,buffer)=>{stored.set(name,{name,buffer});return{id:name,name,size:buffer.length,tag:'t'};},
    download:async f=>stored.get(f.name).buffer,
    add:async b=>{sheetBooks.push({...b,fila:sheetBooks.length+2});return b;},
    patch:async(id,patch)=>{const i=sheetBooks.findIndex(x=>x.id===id);sheetBooks[i]={...sheetBooks[i],...patch};return{...sheetBooks[i]};}
  };
  const c=fixture(t,provider);
  const doc1=await buildDocx({titulo:'El viento en los sauces',autor:'Kenneth Grahame',paginas:'240',editorial:'Alianza',sinopsis:'Clásico ilustrado.'});
  const r1=await c.bulk([
    {name:'viento en los sauces, el 01.jpg',buffer:Buffer.from('img1')},
    {name:'viento en los sauces, el 02.jpg',buffer:Buffer.from('img2')},
    {name:'viento en los sauces, el 03.docx',buffer:doc1}
  ],'Antonio');
  assert.equal(r1.subidos,3);assert.equal(r1.asociados,3);assert.equal(r1.creados,1);assert.equal(r1.avisos.length,0);
  assert.equal(sheetBooks.length,1);
  assert.equal(sheetBooks[0].titulo,'El viento en los sauces');
  assert.equal(sheetBooks[0].estado,'Disponible');
  assert.equal(sheetBooks[0].autor,'Kenneth Grahame');
  assert.deepEqual(sheetBooks[0].portadas,['viento en los sauces, el 01.jpg']);
  assert.deepEqual(sheetBooks[0].contraportadas,['viento en los sauces, el 02.jpg']);
  assert.equal(sheetBooks[0].infoArchivo,'viento en los sauces, el 03.docx');
  // Subir primero solo fotos no crea libro; subir después su 03.docx lo crea enlazando las fotos previas
  const r2=await c.bulk([
    {name:'noche oscura, la 01.jpg',buffer:Buffer.from('img3')},
    {name:'noche oscura, la 02.jpg',buffer:Buffer.from('img4')}
  ],'Antonio');
  assert.equal(r2.creados,0);assert.equal(r2.avisos.length,2);assert.equal(sheetBooks.length,1);
  const doc2=await buildDocx({titulo:'La noche oscura',autor:'Autora Dos',paginas:'110',editorial:'Cátedra',sinopsis:'Poemas.'});
  const r3=await c.bulk([{name:'noche oscura, la 03.docx',buffer:doc2}],'Antonio');
  assert.equal(r3.creados,1);assert.equal(r3.asociados,1);assert.equal(r3.avisos.length,0);
  assert.equal(sheetBooks.length,2);
  assert.deepEqual(sheetBooks[1].portadas,['noche oscura, la 01.jpg']);
  assert.deepEqual(sheetBooks[1].contraportadas,['noche oscura, la 02.jpg']);
  assert.equal(sheetBooks[1].infoArchivo,'noche oscura, la 03.docx');
});
test('En modo hoja Excel A:K conserva portadas y sinopsis locales entre sincronizaciones, desplazamientos de filas y altas desde 03.docx',async t=>{
  let rows=[
    {...cleanBook({titulo:'La Colmena',autor:'Camilo José Cela',editorial:'Noguer',estado:'Disponible'}),id:'r2',fila:2}
  ];
  const docNuevo=await buildDocx({titulo:'¡Escapa, Cris!',autor:'Autora',paginas:'180',editorial:'SM',sinopsis:'Sinopsis local.'});
  const media=[
    {id:'m1',name:'colmena, la 01.jpg',size:50,tag:'t1'},
    {id:'m2',name:'¡escapa, Cris! 01.jpg',size:50,tag:'t2'},
    {id:'m3',name:'¡escapa, Cris! 02.jpg',size:50,tag:'t3'},
    {id:'m4',name:'¡escapa,Cris! 03.docx',size:docNuevo.length,tag:'t4'}
  ];
  const provider={
    name:'Google Sheets + Drive',
    simpleSheet:true,
    listMedia:async()=>media,
    listBooks:async()=>rows.map((r,i)=>({...cleanBook({titulo:r.titulo,autor:r.autor,editorial:r.editorial,estado:r.estado}),id:'r'+(i+2),fila:i+2})),
    download:async f=>f.name==='¡escapa,Cris! 03.docx'?docNuevo:Buffer.from('img'),
    patch:async(id,patch,before)=>({...before,...patch}),
    add:async b=>{rows.push({...b});b.fila=rows.length+1;b.id='r'+b.fila;return b;}
  };
  const c=fixture(t,provider);
  await c.sync();
  assert.equal(rows.length,2,'debe añadir ¡Escapa, Cris! a la hoja A:K');
  assert.equal(c.state.libros.length,2);
  const colmena=c.get('r2');
  assert.deepEqual(colmena.portadas,['colmena, la 01.jpg']);
  const escapa=c.get('r3');
  assert.equal(escapa.titulo,'¡Escapa, Cris!');
  assert.equal(escapa.sinopsis,'Sinopsis local.');
  assert.deepEqual(escapa.portadas,['¡escapa, Cris! 01.jpg']);
  // Al insertar una fila arriba en el Excel (las filas se desplazan +1), conserva portadas y sinopsis de cada libro
  rows=[
    {...cleanBook({titulo:'Nuevo arriba',autor:'Otro',editorial:'Ed',estado:'Disponible'}),id:'r2',fila:2},
    ...rows
  ];
  await c.sync();
  assert.equal(c.state.libros.length,3);
  assert.deepEqual(c.get('r3').portadas,['colmena, la 01.jpg']);
  assert.equal(c.get('r4').sinopsis,'Sinopsis local.');
  assert.deepEqual(c.get('r4').portadas,['¡escapa, Cris! 01.jpg']);
});
test('Emparejado masivo usa addMany, prioriza disponibles, desempata por editorial y tolera erratas y variantes',async t=>{
  let rows=[
    {...cleanBook({titulo:'Manual para los maestros de escuelas de párvulos',autor:'',editorial:'',estado:'Disponible'}),id:'r2',fila:2},
    {...cleanBook({titulo:'Como agua para chocolate',autor:'Laura Esquivel',editorial:'Debolsillo',estado:'Disponible'}),id:'r3',fila:3},
    {...cleanBook({titulo:'Como agua para chocolate',autor:'Laura Esquivel',editorial:'Debolsillo',estado:'Donado'}),id:'r4',fila:4},
    {...cleanBook({titulo:'Los santos inocentes',autor:'Miguel Delibes',editorial:'Destino',estado:'Disponible'}),id:'r5',fila:5},
    {...cleanBook({titulo:'Los santos inocentes',autor:'Miguel Delibes',editorial:'Austral',estado:'Disponible'}),id:'r6',fila:6},
    {...cleanBook({titulo:'Los pilares de la tierra',autor:'Ken Follett',editorial:'Plaza',estado:'Disponible',portadas:['pilares de la tierra, los 01.jpg']}),id:'r7',fila:7},
    {...cleanBook({titulo:'Los pilares de la tierra',autor:'Ken Follett',editorial:'Debolsillo',estado:'Disponible'}),id:'r8',fila:8},
    {...cleanBook({titulo:'La España de los Reyes Católicos',autor:'Autor',editorial:'Ed',estado:'Disponible'}),id:'r9',fila:9},
    {...cleanBook({titulo:'La piedra lunar I',autor:'Wilkie Collins',editorial:'Ed',estado:'Disponible'}),id:'r10',fila:10},
    {...cleanBook({titulo:'La piedra lunar II',autor:'Wilkie Collins',editorial:'Ed',estado:'Disponible'}),id:'r11',fila:11},
    {...cleanBook({titulo:'Ya completo',autor:'A',editorial:'E',estado:'Disponible',infoArchivo:'ya completo 03.docx'}),id:'r12',fila:12}
  ];
  const docCoincide=await buildDocx({titulo:'Manual para los maestros de escuelas de párvulos',autor:'Autora',paginas:'120',editorial:'Ed',sinopsis:'Manual real.'});
  const docChoco=await buildDocx({titulo:'Como agua para chocolate',autor:'Laura Esquivel',paginas:'240',editorial:'Debolsillo',sinopsis:'Novela.'});
  const docSantosA=await buildDocx({titulo:'Los santos inocentes',autor:'Miguel Delibes',paginas:'180',editorial:'Austral',sinopsis:'Edición Austral.'});
  const docSantosB=await buildDocx({titulo:'Los santos inocentes',autor:'Miguel Delibes',paginas:'190',editorial:'Destino',sinopsis:'Edición Destino.'});
  const docYaCompleto=await buildDocx({titulo:'Ya completo',autor:'A',paginas:'100',editorial:'E',sinopsis:'Otro.'});
  const docA=await buildDocx({titulo:'Libro Nuevo A',autor:'Autor A',paginas:'100',editorial:'Ed A',sinopsis:'Sin A'});
  const docB=await buildDocx({titulo:'Libro Nuevo B',autor:'Autor B',paginas:'200',editorial:'Ed B',sinopsis:'Sin B'});
  const downloads=[];
  let addManyCalls=0;
  const media=[
    {id:'m1',name:'manual para los maestros de párvulos 01.jpg',size:50,tag:'t1'},
    {id:'m2',name:'manual para los maestros de párvulos 03.docx',size:docCoincide.length,tag:'t2'},
    {id:'m3',name:'como agua para chocolote 03.docx',size:docChoco.length,tag:'t3'},
    {id:'m4',name:'santos inocentes, los 01a.jpg',size:50,tag:'t4'},
    {id:'m5',name:'santos inocentes, los 03a.docx',size:docSantosA.length,tag:'t5'},
    {id:'m6',name:'santos inocentes, los 01b.jpg',size:50,tag:'t6'},
    {id:'m7',name:'santos inocentes, los 03b.docx',size:docSantosB.length,tag:'t7'},
    {id:'m8',name:'pilares de la tierra, los 01 (2).jpg',size:50,tag:'t8'},
    {id:'m9',name:'españa de los reyes católiocos, la 01.jpg',size:50,tag:'t9'},
    {id:'m10',name:'piedra lunar, la 01 (II).jpg',size:50,tag:'t10'},
    {id:'m11',name:'otro nombre raro 03.docx',size:docYaCompleto.length,tag:'t11'},
    {id:'m12',name:'libro nuevo a 03.docx',size:docA.length,tag:'t12'},
    {id:'m13',name:'libro nuevo b 03.docx',size:docB.length,tag:'t13'}
  ];
  const provider={
    name:'Google Sheets + Drive',
    simpleSheet:true,
    listMedia:async()=>media,
    listBooks:async()=>rows.map((r,i)=>({...cleanBook(r),id:'r'+(i+2),fila:i+2})),
    download:async f=>{
      downloads.push(f.name);
      if(f.name.includes('manual'))return docCoincide;
      if(f.name.includes('chocolote'))return docChoco;
      if(f.name.includes('03a'))return docSantosA;
      if(f.name.includes('03b'))return docSantosB;
      if(f.name.includes('raro'))return docYaCompleto;
      if(f.name.includes('nuevo a'))return docA;
      return docB;
    },
    patch:async(id,patch,before)=>({...before,...patch}),
    add:async b=>{rows.push({...b});b.fila=rows.length+1;b.id='r'+b.fila;return b;},
    addMany:async list=>{
      addManyCalls++;
      return list.map(b=>{rows.push({...b});b.fila=rows.length+1;b.id='r'+b.fila;return b;});
    }
  };
  const c=fixture(t,provider);
  const res=await c.linkPending();
  assert.equal(addManyCalls,1,'debe usar addMany en lote para los 2 libros nuevos');
  assert.equal(res.creados,2);
  assert.equal(rows.length,13);
  // Manual enlazado por TITULO interno sin duplicar
  assert.deepEqual(c.get('r2').portadas,['manual para los maestros de párvulos 01.jpg']);
  assert.equal(c.get('r2').infoArchivo,'manual para los maestros de párvulos 03.docx');
  // Errata leve "como agua para chocolote" va al ejemplar Disponible (r3) y NO al Donado (r4)
  assert.equal(c.get('r3').infoArchivo,'como agua para chocolote 03.docx');
  assert.equal(c.get('r4').infoArchivo,'');
  // Variantes 01a/01b desempatadas por Editorial del .docx (Austral -> r6, Destino -> r5)
  assert.deepEqual(c.get('r5').portadas,['santos inocentes, los 01b.jpg']);
  assert.deepEqual(c.get('r6').portadas,['santos inocentes, los 01a.jpg']);
  // Variante (2) va al segundo ejemplar sin pisar el primero
  assert.deepEqual(c.get('r7').portadas,['pilares de la tierra, los 01.jpg']);
  assert.deepEqual(c.get('r8').portadas,['pilares de la tierra, los 01 (2).jpg']);
  // Errata leve en foto se enlaza al libro correcto
  assert.deepEqual(c.get('r9').portadas,['españa de los reyes católiocos, la 01.jpg']);
  // Tomo (II) va al Tomo II (r11) y NO al Tomo I (r10)
  assert.deepEqual(c.get('r10').portadas,[]);
  assert.deepEqual(c.get('r11').portadas,['piedra lunar, la 01 (II).jpg']);
  // En la siguiente sincronizacion no vuelve a descargar el docx ya omitido sin hueco
  downloads.length=0;
  await c.autoLinkFromMedia();
  assert.equal(downloads.length,0,'no debe redescargar docx omitidos en bucle');
});
test('diagnostico ignora archivos basura del sistema y plantillas en sinAsignar',async t=>{
  const media=[
    {id:'1',name:'Thumbs.db',size:10,tag:'t1'},
    {id:'2',name:'desktop.ini',size:10,tag:'t2'},
    {id:'3',name:'.DS_Store',size:10,tag:'t3'},
    {id:'4',name:'~$temporal.docx',size:10,tag:'t4'},
    {id:'5',name:'0 plantilla ficha.docx',size:10,tag:'t5'},
    {id:'6',name:'libro real sin asignar 01.jpg',size:10,tag:'t6'}
  ];
  const provider={name:'Mock',listMedia:async()=>media,listBooks:async()=>[]};
  const c=fixture(t,provider);
  await c.sync();
  const diag=c.diagnostico();
  const sinAsignar=diag.avisos.find(a=>a.nombre==='Archivos sin asignar');
  assert.ok(sinAsignar);
  assert.deepEqual(sinAsignar.items.map(i=>i.archivo),['libro real sin asignar 01.jpg']);
});

