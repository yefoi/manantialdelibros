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
  const docBuf=await buildDocx({titulo:'Libro numero 1',paginas:'250',genero:'Ensayo',sinopsis:'Sinopsis asignada manualmente.'});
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
  assert.equal(assigned.paginas,'250');assert.equal(assigned.genero,'Ensayo');assert.equal(assigned.sinopsis,'Sinopsis asignada manualmente.');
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
