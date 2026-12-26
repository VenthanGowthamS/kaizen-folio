'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../public/files.js');

test('dates come from camera, phone and WhatsApp file names, and never from nonsense', () => {
  const today = new Date(2026, 11, 26);
  const cases = { 'IMG_20240512_103000.jpg': '2024-05-12', 'PXL_20230101_1.jpg': '2023-01-01', 'IMG-20240512-WA0001.jpg': '2024-05-12', '2024-05-12 sports day.jpg': '2024-05-12',
    'Screenshot 2024.05.12.png': '2024-05-12', 'IMG_1234.jpg': null, '20241350.jpg': null, '20240230.jpg': null, 'IMG_20990101.jpg': null, '1202405121.jpg': null };
  for (const [name, want] of Object.entries(cases)) assert.equal(F.dateFromName(name, today), want, name);
});

// A minimal photo header: EXIF block with DateTimeOriginal, in either byte order.
function exif(date, little = true) {
  const b = new ArrayBuffer(12 + 80); const v = new DataView(b); const at = 12;
  new Uint8Array(b).set([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0x45, 0x78, 0x69, 0x66, 0, 0]);
  const u16 = (o, n) => v.setUint16(at + o, n, little), u32 = (o, n) => v.setUint32(at + o, n, little);
  v.setUint16(at, little ? 0x4949 : 0x4d4d); u16(2, 42); u32(4, 8);
  u16(8, 1); u16(10, 0x8769); u16(12, 4); u32(14, 1); u32(18, 26);
  u16(26, 1); u16(28, 0x9003); u16(30, 2); u32(32, 20); u32(36, 44);
  new Uint8Array(b).set(Buffer.from(`${date} 10:00:00\0`), at + 44);
  return b;
}
test('the day a photo was taken is read from inside it, and damaged files do no harm', async () => {
  assert.equal(F.dateFromExif(exif('2021:07:09')), '2021-07-09');
  assert.equal(F.dateFromExif(exif('2021:07:09', false)), '2021-07-09');
  assert.equal(F.dateFromExif(exif('0000:00:00')), null);
  assert.equal(F.dateFromExif(exif('2021:07:09').slice(0, 50)), null);
  assert.equal(F.dateFromExif(new ArrayBuffer(3)), null);
  const file = new File([exif('2021:07:09')], 'IMG_20240101.jpg', { type: 'image/jpeg' });
  assert.equal(await F.dateOf({ file, name: file.name, mime: 'image/jpeg' }), '2021-07-09', 'the camera wins over the name');
});

test('photos become one moment per day, newest first, with a title only when the name means something', () => {
  const g = F.groupByDay([
    { name: 'IMG_1.jpg', date: '2024-05-12', folder: 'Sports day' }, { name: 'IMG_2.jpg', date: '2024-05-12', folder: 'Sports day' },
    { name: 'Ballet certificate.pdf', date: '2025-01-02', folder: '' }, { name: 'DSC_0009.JPG', date: '2023-01-02', folder: 'IMG_2023' }]);
  assert.deepEqual(g.map((x) => [x.date, x.title, x.items.length]), [['2025-01-02', 'Ballet certificate', 1], ['2024-05-12', 'Sports day', 2], ['2023-01-02', '', 1]]);
});

test('files with no type from the browser are recognised by name (HEIC on Windows), others are refused', () => {
  assert.equal(F.mimeFor('IMG_1.HEIC', ''), 'image/heic');
  assert.equal(F.mimeFor('clip.MOV', 'application/octet-stream'), 'video/quicktime');
  assert.equal(F.mimeFor('notes.docx', ''), null);
  assert.equal(F.mimeFor('page.svg', 'image/svg+xml'), null);
});
