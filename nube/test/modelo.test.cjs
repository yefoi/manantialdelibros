'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { cleanBook, writeExcel, readExcel, rowsToBooks, HEADERS, bookToRow, revision, titleFromFileBase, docxFields } = require('../modelo.cjs');
const JSZip = require('jszip');
const sample = () => ({ ...cleanBook({ titulo: 'El río', autor: 'Autora', estado: 'Disponible', estanteria: '0', fechaEntrada: '2026-11-17', portadas: ['río 01.jpg'] }), id: 'r2' });
test('El Excel preparado conserva IDs, estantería cero, fechas y asociaciones', async () => {
  const book = sample(), buffer = await writeExcel([book]), loaded = await readExcel(buffer);
  assert.equal(loaded[0].id, 'r2'); assert.equal(loaded[0].estanteria, '0'); assert.equal(loaded[0].fechaEntrada, '2026-11-17'); assert.deepEqual(loaded[0].portadas, ['río 01.jpg']); assert.equal(revision(loaded[0]), revision(book));
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buffer); assert.ok(wb.getWorksheet('Catalogo').getTable('Catalogo')); assert.equal(wb.getWorksheet('Catalogo').getCell('L1').value, 'ID_WEB');
  assert.equal(wb.getWorksheet('Catalogo').getCell('A2').value, 'El'); assert.equal(wb.getWorksheet('Catalogo').getCell('B2').value, 'río');
  assert.equal(wb.getWorksheet('Listas'), undefined);
  assert.equal(wb.getWorksheet('Catalogo').getCell('E2').dataValidation?.errorStyle, 'warning');
  assert.equal(wb.getWorksheet('Catalogo').getCell('H2').dataValidation?.errorStyle, 'warning');
});
test('Importa el esquema original A:K y asigna identificadores únicos', async () => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Original'); ws.addRow(HEADERS.slice(0, 11));
  ws.addRow(['El','río','Autora','','Novela',0,'2','PRESTADO',46343,'','']); ws.addRow(['El','río','Autora','','Novela',0,'2','Disponible']);
  const loaded = await readExcel(Buffer.from(await wb.xlsx.writeBuffer())); assert.equal(loaded.length, 2); assert.equal(loaded[0].titulo, 'El río'); assert.equal(loaded[0].estanteria, '0'); assert.notEqual(loaded[0].id, loaded[1].id); assert.match(loaded[0].fechaEntrada, /^2026-/);
});
test('Rechaza esquema externo incorrecto e IDs duplicados antes de reemplazar el catálogo', () => {
  const row = bookToRow(sample()); assert.throws(() => rowsToBooks([HEADERS, row, row]), /duplicado/); assert.throws(() => rowsToBooks([HEADERS.slice(0,11), row]), /19 columnas/);
});
test('Los textos que parecen fórmulas se exportan como texto', async () => {
  const b = sample(); b.titulo = '=HYPERLINK("https://example.com")'; const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await writeExcel([b])); assert.equal(wb.getWorksheet('Catalogo').getCell('B2').type, ExcelJS.ValueType.String);
});
test('Rechaza archivos sin ZIP válido', async () => { await assert.rejects(readExcel(Buffer.from('No es un excel')), /válido/); });
test('Reconstruye títulos con artículo invertido y extrae campos de docx con saltos de línea y entidades XML', async () => {
  assert.equal(titleFromFileBase('Dios de las pequeñas cosas,El'), 'El Dios de las pequeñas cosas');
  assert.equal(titleFromFileBase('¡escapa, Cris!'), '¡Escapa, Cris!');
  assert.equal(titleFromFileBase('habana, la'), 'La habana');
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>TITULO: L&apos;amour&#8217;s</w:t><w:br/><w:t>AUTOR: Ana</w:t><w:br/><w:t>PAGINA: 210</w:t><w:br/><w:t>SINOPSIS:</w:t></w:r></w:p><w:p><w:r><w:t>Historia breve.</w:t></w:r></w:p></w:body></w:document>');
  const fields = await docxFields(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(fields.titulo, "L'amour’s");
  assert.equal(fields.autor, 'Ana');
  assert.equal(fields.paginas, '210');
  assert.equal(fields.sinopsis, 'Historia breve.');
});
test('writeExcel limpia caracteres de control XML inválidos y conserva caracteres especiales', async () => {
  const b = { ...cleanBook({ titulo: 'Río & <Mar> "Azul"', autor: 'A\x00B\x0bC\x1fD', sinopsis: 'Línea 1\nLínea 2\tOK', estado: 'Disponible' }), id: 'r2' };
  const buf = await writeExcel([b]);
  const loaded = await readExcel(buf);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].titulo, 'Río & <Mar> "Azul"');
  assert.equal(loaded[0].autor, 'ABCD');
  assert.equal(loaded[0].sinopsis, 'Línea 1\nLínea 2\tOK');
});

