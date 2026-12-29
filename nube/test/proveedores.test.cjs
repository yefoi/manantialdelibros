'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Microsoft, Google } = require('../proveedores.cjs');
const { HEADERS, cleanBook, bookToRow } = require('../modelo.cjs');
const book = id => ({ ...cleanBook({ titulo: 'Libro ' + id, estado: 'Disponible', autor: 'Autor' }), id });
const response = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type':'application/json' } });
const msClient = { getTokenCache: () => ({ getAllAccounts: async () => [{}] }), acquireTokenSilent: async () => ({ accessToken:'test-token' }) };
test('Microsoft localiza por ID tras ordenar y escribe solo las celdas cambiadas', async () => {
  const before=book('uno'), other=book('dos'), calls=[];
  const provider=new Microsoft({ MS_DRIVE_ID:'unidad',MS_EXCEL_ID:'excel',MS_FOLDER_ID:'fotos' },'.',{client:msClient,fetcher:async(url,options)=>{calls.push({url,options}); return response(options.method==='GET'?{address:'Catalogo!A1:S3',values:[HEADERS,bookToRow(other),bookToRow(before)]}:{});}});
  await provider.patch('uno',{estado:'Prestado'},before); const patch=calls.find(c=>c.options.method==='PATCH'); assert.match(patch.url,/A3:S3/); const values=JSON.parse(patch.options.body).values[0]; assert.equal(values[7],'Prestado'); assert.equal(values[1],null); assert.equal(values[11],null);
});
test('Microsoft detecta cambios remotos y no envía un PATCH', async () => {
  const before=book('uno'), remote={...before,estado:'Donado'};let writes=0;
  const provider=new Microsoft({MS_DRIVE_ID:'u',MS_EXCEL_ID:'e',MS_FOLDER_ID:'f'},'.',{client:msClient,fetcher:async(url,o)=>{if(o.method!=='GET')writes++;return response({address:'Catalogo!A1:S2',values:[HEADERS,bookToRow(remote)]});}});
  await assert.rejects(provider.patch('uno',{estado:'Prestado'},before),e=>e.status===409);assert.equal(writes,0);
});
test('Microsoft evita reenviar una alta cuyo ID ya existe', async () => {
  const existing=book('uno');let writes=0;const provider=new Microsoft({MS_DRIVE_ID:'u',MS_EXCEL_ID:'e',MS_FOLDER_ID:'f'},'.',{client:msClient,fetcher:async(url,o)=>{if(o.method!=='GET')writes++;return response({address:'Catalogo!A1:S2',values:[HEADERS,bookToRow(existing)]});}}); await provider.add(existing);assert.equal(writes,0);
});
test('Un enlace de paginación ajeno a Graph nunca recibe el token Microsoft',async()=>{
  let calls=0;const provider=new Microsoft({MS_DRIVE_ID:'u',MS_EXCEL_ID:'e',MS_FOLDER_ID:'f'},'.',{client:msClient,fetcher:async()=>{calls++;return response({value:[],'@odata.nextLink':'https://example.com/steal'});}});await assert.rejects(provider.listMedia(),/inesperado/);assert.equal(calls,1);
});
test('Google guarda texto RAW solo en campos editados y escapa el nombre de pestaña',async()=>{
  const before=book('uno'),calls=[];const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'f',GOOGLE_SHEET_NAME:"Cat'álogo"},'.',{client:{getAccessToken:async()=>({token:'test-token'})},fetcher:async(url,o)=>{calls.push({url,o});return response(o.method==='GET'?{values:[HEADERS,bookToRow(before)]}:{});}});
  await provider.patch('uno',{titulo:'=Texto literal'},before);const write=calls.find(c=>c.o.method==='POST');const data=JSON.parse(write.o.body);assert.equal(data.valueInputOption,'RAW');assert.equal(data.data.length,2);assert.ok(data.data.some(c=>c.range==="'Cat''álogo'!B2"&&c.values[0][0]==='=Texto literal'));assert.ok(data.data.some(c=>c.range.endsWith('A2')&&c.values[0][0]===''));
  calls.length=0;await provider.patch('uno',{titulo:'La odisea'},before);const write2=calls.find(c=>c.o.method==='POST');const data2=JSON.parse(write2.o.body);assert.ok(data2.data.some(c=>c.range==="'Cat''álogo'!A2"&&c.values[0][0]==='La'));assert.ok(data2.data.some(c=>c.range==="'Cat''álogo'!B2"&&c.values[0][0]==='odisea'));
});
test('Google pagina las fotos y excluye documentos nativos de Google',async()=>{
  let page=0;const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'f'},'.',{client:{getAccessToken:async()=>({token:'test-token'})},fetcher:async()=>response(++page===1?{files:[{id:'1',name:'foto.jpg',size:'40',mimeType:'image/jpeg'}],nextPageToken:'next'}:{files:[{id:'2',name:'Documento',mimeType:'application/vnd.google-apps.document'}]})});assert.equal((await provider.listMedia()).length,1);assert.equal(page,2);
});
test('Una fila nueva escrita en Microsoft recibe un ID sin cambiar los existentes',async()=>{
  const row=bookToRow(book('uno'));row[11]='';let ids;
  const provider=new Microsoft({MS_DRIVE_ID:'u',MS_EXCEL_ID:'e',MS_FOLDER_ID:'f'},'.',{client:msClient,fetcher:async(url,o)=>{if(o.method==='PATCH'){ids=JSON.parse(o.body).values;return response({});}return response({address:'Catalogo!A1:S2',values:[HEADERS,row]});}});
  const result=await provider.listBooks();assert.match(result[0].id,/^[a-f0-9-]{36}$/);assert.equal(ids[0][0],result[0].id);
});
test('Google asigna ID a las altas de la hoja antes de incorporarlas al catálogo',async()=>{
  const row=bookToRow(book('uno'));row[11]='';let write;
  const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'f'},'.',{client:{getAccessToken:async()=>({token:'test-token'})},fetcher:async(url,o)=>{if(o.method==='POST'){write=JSON.parse(o.body);return response({});}return response({values:[HEADERS,row]});}});
  const result=await provider.listBooks();assert.equal(write.data[0].range,"'Catalogo'!L2");assert.equal(write.data[0].values[0][0],result[0].id);
});
test('Google envía fotos retiradas a la papelera de Drive y las restaura al deshacer',async()=>{
  const calls=[];
  const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'f'},'.',{client:{getAccessToken:async()=>({token:'test-token'})},fetcher:async(url,o)=>{
    calls.push({url,o});
    if(url.includes('trashed+%3D+true'))return response({files:[{id:'id-vieja',name:'portada.jpg',size:'100',md5Checksum:'abc'}]});
    return response({id:'id-vieja',name:'portada.jpg',size:'100',md5Checksum:'abc',trashed:false});
  }});
  await provider.trash({id:'id-vieja',name:'portada.jpg'});
  assert.equal(calls[0].o.method,'PATCH');assert.deepEqual(JSON.parse(calls[0].o.body),{trashed:true});
  const restored=await provider.restore('portada.jpg');
  assert.equal(restored.id,'id-vieja');assert.equal(calls[2].o.method,'PATCH');assert.deepEqual(JSON.parse(calls[2].o.body),{trashed:false});
});
test('Google usa subcarpeta _papelera como respaldo en carpetas compartidas de otro dueño y restaura al deshacer',async()=>{
  const calls=[];
  const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'carpeta-compartida'},'.',{client:{getAccessToken:async()=>({token:'test-token'})},fetcher:async(url,o)=>{
    calls.push({url,o});
    if(o.method==='PATCH'&&o.body&&JSON.parse(o.body).trashed===true)return new Response(JSON.stringify({error:{message:'insufficientFilePermissions'}}),{status:403,headers:{'Content-Type':'application/json'}});
    if(url.includes('_papelera')&&o.method==='GET')return response({files:[]});
    if(o.method==='POST'&&url.includes('/drive/v3/files'))return response({id:'id-subpapelera'});
    if(url.includes('trashed+%3D+true'))return response({files:[]});
    if(url.includes('id-subpapelera')&&o.method==='GET')return response({files:[{id:'id-ajena',name:'ajena.jpg',size:'200',md5Checksum:'xyz'}]});
    return response({id:'id-ajena',name:'ajena.jpg',size:'200',md5Checksum:'xyz'});
  }});
  await provider.trash({id:'id-ajena',name:'ajena.jpg'});
  assert.ok(calls.some(c=>c.o.method==='PATCH'&&c.url.includes('addParents=id-subpapelera')&&c.url.includes('removeParents=carpeta-compartida')));
  const restored=await provider.restore('ajena.jpg');
  assert.equal(restored.id,'id-ajena');
  assert.ok(calls.some(c=>c.o.method==='PATCH'&&c.url.includes('addParents=carpeta-compartida')&&c.url.includes('removeParents=id-subpapelera')));
});
test('Google lee, edita y añade filas directamente en un archivo Excel .xlsx alojado en Drive',async()=>{
  const ExcelJS=require('exceljs');
  const wb=new ExcelJS.Workbook();
  const ws=wb.addWorksheet('Biblioteca');
  ws.addRow(['ARTICULO','TITULO','AUTOR','EDITORIAL','SIGNATURA','ESTANTERIA','BALDA','ESTADO','F. ENTRADA','F.SALIDA','Observaciones']);
  ws.addRow(['La','Colmena','Camilo José Cela','Noguer','Novela','1','2','Disponible','2026-10-01','','']);
  let xlsxBuf=Buffer.from(await wb.xlsx.writeBuffer());
  let rev=1;
  const provider=new Google({GOOGLE_SHEET_ID:'xlsx-file',GOOGLE_FOLDER_ID:'f'},'.',{
    client:{getAccessToken:async()=>({token:'test-token'})},
    fetcher:async(url,o)=>{
      if(url.startsWith('https://sheets.googleapis.com/'))return new Response(JSON.stringify({error:{message:'This operation is not supported for this document. The document must not be an Office file.'}}),{status:400,headers:{'Content-Type':'application/json'}});
      if(o.method==='PATCH'&&url.includes('uploadType=media')){xlsxBuf=Buffer.from(o.body);rev++;return response({id:'xlsx-file',md5Checksum:'v'+rev});}
      if(url.includes('fields=id,md5Checksum'))return response({id:'xlsx-file',md5Checksum:'v'+rev});
      if(url.includes('alt=media'))return new Response(xlsxBuf,{status:200});
      return response({});
    }
  });
  const books=await provider.listBooks();
  assert.equal(provider.excelInDrive,true);
  assert.equal(provider.simpleSheet,true);
  assert.equal(provider.sheet,'Biblioteca');
  assert.equal(books.length,1);
  assert.equal(books[0].id,'r2');
  assert.equal(books[0].titulo,'La Colmena');
  await provider.patch('r2',{estado:'Prestado'},books[0]);
  const added=await provider.add({...cleanBook({titulo:'El Quijote',autor:'Cervantes',estado:'Disponible'}),id:'tmp'});
  assert.equal(added.id,'r3');
  assert.equal(added.fila,3);
  const books2=await provider.listBooks();
  assert.equal(books2.length,2);
  assert.equal(books2[0].estado,'Prestado');
  assert.equal(books2[1].titulo,'El Quijote');
});
test('Google detecta pestaña Biblioteca y trabaja nativamente con hojas Excel de 11 columnas A:K sin tocar L:S',async()=>{
  const sheetRows=[
    ['ARTICULO','TITULO','AUTOR','EDITORIAL','SIGNATURA','ESTANTERIA','BALDA','ESTADO','F. ENTRADA','F.SALIDA','Observaciones'],
    ['La ','Colmena','Camilo José Cela','Noguer','','','','Disponible','2026-10-01','','']
  ];
  const calls=[];
  const provider=new Google({GOOGLE_SHEET_ID:'s',GOOGLE_FOLDER_ID:'f'},'.',{
    client:{getAccessToken:async()=>({token:'test-token'})},
    fetcher:async(url,o)=>{
      calls.push({url,o});
      if(url.includes("Catalogo'!A%3AS"))return new Response(JSON.stringify({error:{message:"Unable to parse range: 'Catalogo'!A:S"}}),{status:400,headers:{'Content-Type':'application/json'}});
      if(url.includes('fields=sheets.properties.title'))return response({sheets:[{properties:{title:'Biblioteca'}}]});
      if(url.includes('fields=sheets.properties(sheetId,title)'))return response({sheets:[{properties:{sheetId:77,title:'Biblioteca'}}]});
      if(o.method==='POST'&&url.includes(':batchUpdate')&&!url.includes('/values:batchUpdate')){
        const req0=JSON.parse(o.body).requests[0];
        if(req0?.deleteDimension){sheetRows.splice(req0.deleteDimension.range.startIndex,1);}
        return response({});
      }
      if(o.method==='POST'&&url.includes(':append')){
        const vals=JSON.parse(o.body).values;
        const start=sheetRows.length+1;
        sheetRows.push(...vals);
        return response({updates:{updatedRange:"'Biblioteca'!A"+start+":K"+sheetRows.length}});
      }
      if(o.method==='POST'&&url.includes('batchUpdate'))return response({});
      return response({values:sheetRows});
    }
  });
  const books=await provider.listBooks();
  assert.equal(provider.sheet,'Biblioteca');
  assert.equal(provider.simpleSheet,true);
  assert.equal(books.length,1);
  assert.equal(books[0].id,'r2');
  assert.equal(books[0].titulo,'La Colmena');
  // Patch de campos solo locales (portadas/sinopsis) NO debe escribir ni leer Google Sheets
  calls.length=0;
  const withCover=await provider.patch('r2',{portadas:['colmena, la 01.jpg'],sinopsis:'Texto'},books[0]);
  assert.equal(calls.length,0);
  assert.deepEqual(withCover.portadas,['colmena, la 01.jpg']);
  // Patch de campo A:K escribe solo en A:K y conserva portadas/sinopsis locales
  const updated=await provider.patch('r2',{estado:'Prestado'},withCover);
  const write=calls.find(c=>c.o.method==='POST');
  const body=JSON.parse(write.o.body);
  assert.equal(body.data.length,1);
  assert.equal(body.data[0].range,"'Biblioteca'!H2");
  assert.equal(body.data[0].values[0][0],'Prestado');
  assert.deepEqual(updated.portadas,['colmena, la 01.jpg']);
  assert.equal(updated.sinopsis,'Texto');
  // Alta escribe solo 11 columnas A:K y devuelve id r3
  const added=await provider.add({...cleanBook({titulo:'El Quijote',autor:'Cervantes',estado:'Disponible',portadas:['quijote, el 01.jpg']}),id:'tmp'});
  assert.equal(added.id,'r3');
  assert.equal(added.fila,3);
  assert.equal(sheetRows[2].length,11);
  assert.equal(sheetRows[2][0],'El');
  assert.equal(sheetRows[2][1],'Quijote');
  // Alta en lote addMany escribe varias filas en una sola llamada append
  calls.length=0;
  const multi=await provider.addMany([
    {...cleanBook({titulo:'Libro Uno',estado:'Disponible'}),id:'t1'},
    {...cleanBook({titulo:'Libro Dos',estado:'Disponible'}),id:'t2'}
  ]);
  const appendCalls=calls.filter(c=>c.o.method==='POST'&&c.url.includes(':append'));
  assert.equal(appendCalls.length,1);
  assert.equal(multi[0].id,'r4');
  assert.equal(multi[1].id,'r5');
  // Eliminar fila envia deleteDimension al sheetId real (77)
  calls.length=0;
  await provider.remove('r4',multi[0]);
  const delCall=calls.find(c=>c.o.method==='POST'&&c.url.includes(':batchUpdate')&&!c.url.includes('/values:batchUpdate'));
  assert.ok(delCall);
  const delReq=JSON.parse(delCall.o.body).requests[0].deleteDimension.range;
  assert.equal(delReq.sheetId,77);
  assert.equal(delReq.startIndex,3);
  assert.equal(delReq.endIndex,4);
  assert.equal(sheetRows.length,4);
});
test('Microsoft.remove elimina la fila usando el nombre de pestaña configurado',async()=>{
  const target=book('uno'),calls=[];
  const provider=new Microsoft({MS_DRIVE_ID:'u',MS_EXCEL_ID:'e',MS_FOLDER_ID:'f',MS_SHEET_NAME:'Biblioteca'},'.',{
    client:msClient,
    fetcher:async(url,o)=>{
      calls.push({url,o});
      return response(o.method==='GET'?{address:'Biblioteca!A1:S2',values:[HEADERS,bookToRow(target)]}:{});
    }
  });
  await provider.remove('uno',target);
  const del=calls.find(c=>c.o.method==='POST');
  assert.ok(del);
  assert.match(del.url,/\/worksheets\/Biblioteca\/range\(address='A2:S2'\)\/delete$/);
  assert.deepEqual(JSON.parse(del.o.body),{shift:'Up'});
});

