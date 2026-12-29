import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DataProcessorError,
  detectFormat,
  formatIssueReport,
  getActionOptions,
  getCleanRows,
  getProblemRows,
  parseInput,
  reviewData,
  searchRows,
  summarizeIssues,
} from '../src/data-processor.js';

const CLEAN_CSV = ['nama,tugas,jam', 'Ani,Menulis laporan,2', 'Budi,Review kode,4', 'Citra,Menulis laporan,3'].join('\n');

const DIRTY_CSV = ['tugas,jam', 'Menulis,2', ',abc', 'Review,', 'Baca, 3 ', ''].join('\n');

function throwsCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof DataProcessorError, `error harus DataProcessorError, dapat: ${error}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    return true;
  });
}

function issuesBy(result, issueType) {
  return result.issues.filter((item) => item.issueType === issueType);
}

// ---------------------------------------------------------------------------
// detectFormat
// ---------------------------------------------------------------------------

test('detectFormat mengenali JSON, CSV, dan lines dari isi maupun ekstensi file', () => {
  assert.equal(detectFormat('[{"a":1}]'), 'json');
  assert.equal(detectFormat('{"a":1}'), 'json');
  assert.equal(detectFormat('a,b\n1,2\n3,4'), 'csv');
  assert.equal(detectFormat('a;b\n1;2\n3;4'), 'csv');
  assert.equal(detectFormat('Belajar, 2 jam'), 'lines');
  assert.equal(detectFormat('baris satu\nbaris dua'), 'lines');

  assert.equal(detectFormat('a,b\n1,2', { fileName: 'data.json' }), 'json');
  assert.equal(detectFormat('halo\napa kabar', { fileName: 'data.csv' }), 'csv');
  assert.equal(detectFormat('a,b\n1,2', { fileName: 'app.log' }), 'lines');
  assert.equal(detectFormat('a\tb\n1\t2', { fileName: 'data.tsv' }), 'csv');
});

test('detectFormat menolak masukan bukan teks', () => {
  throwsCode(() => detectFormat(123), 'INVALID_INPUT');
  throwsCode(() => detectFormat(null), 'INVALID_INPUT');
});

// ---------------------------------------------------------------------------
// parseInput — validasi opsi & input
// ---------------------------------------------------------------------------

test('parseInput menolak input kosong, bukan teks, dan opsi tidak valid', () => {
  throwsCode(() => parseInput(42), 'INVALID_INPUT');
  throwsCode(() => parseInput(null), 'INVALID_INPUT');
  throwsCode(() => parseInput(''), 'EMPTY_INPUT');
  throwsCode(() => parseInput('   \n\t  '), 'EMPTY_INPUT');
  throwsCode(() => parseInput('a,b\n1,2', { format: 'xml' }), 'INVALID_OPTION');
  throwsCode(() => parseInput('a,b\n1,2', { columnTypes: [] }), 'INVALID_OPTION');
  throwsCode(() => parseInput('a,b\n1,2', { columnTypes: { a: 'date' } }), 'INVALID_OPTION');
});

// ---------------------------------------------------------------------------
// parseInput — CSV
// ---------------------------------------------------------------------------

test('parseInput CSV bersih: kolom, tipe, nilai, angka, dan tanpa masalah', () => {
  const result = parseInput(CLEAN_CSV);

  assert.equal(result.format, 'csv');
  assert.equal(result.delimiter, ',');
  assert.deepEqual(result.columns, ['nama', 'tugas', 'jam']);
  assert.deepEqual(result.columnTypes, { nama: 'text', tugas: 'text', jam: 'number' });
  assert.equal(result.totalRows, 3);
  assert.deepEqual(result.issues, []);

  const [first, second] = result.rows;
  assert.equal(first.rowIndex, 0);
  assert.deepEqual(first.values, { nama: 'Ani', tugas: 'Menulis laporan', jam: '2' });
  assert.deepEqual(first.numbers, { jam: 2 });
  assert.deepEqual(first.raw, ['Ani', 'Menulis laporan', '2']);
  assert.deepEqual(second.numbers, { jam: 4 });
});

test('parseInput CSV mendeteksi delimiter titik-koma dan tab (file .tsv)', () => {
  const semicolon = parseInput('nama;nilai\nA;10\nB;20');
  assert.equal(semicolon.format, 'csv');
  assert.equal(semicolon.delimiter, ';');
  assert.deepEqual(semicolon.columns, ['nama', 'nilai']);
  assert.deepEqual(semicolon.columnTypes, { nama: 'text', nilai: 'number' });
  assert.deepEqual(semicolon.issues, []);

  const tsv = parseInput('nama\tnilai\nA\t10\nB\t20', { fileName: 'data.tsv' });
  assert.equal(tsv.format, 'csv');
  assert.equal(tsv.delimiter, '\t');
  assert.deepEqual(tsv.columns, ['nama', 'nilai']);
  assert.deepEqual(tsv.rows[1].numbers, { nilai: 20 });
  assert.deepEqual(tsv.issues, []);

  const explicit = parseInput('nama|nilai\nA|5\nB|6', { fileName: 'data.csv', delimiter: '|' });
  assert.equal(explicit.delimiter, '|');
  assert.deepEqual(explicit.rows[0].numbers, { nilai: 5 });
});

test('parseInput CSV menangani kutip, koma di dalam kutip, kutip ganda, dan baris baru dalam sel', () => {
  const raw = 'nama,catatan\n"Ani, S.Pd","Baris 1\nBaris 2"\nBudi,"Kata ""ok"""';
  const result = parseInput(raw, { format: 'csv' });

  assert.deepEqual(result.issues, []);
  assert.equal(result.totalRows, 2);
  assert.deepEqual(result.rows[0].values, { nama: 'Ani, S.Pd', catatan: 'Baris 1\nBaris 2' });
  assert.deepEqual(result.rows[1].values, { nama: 'Budi', catatan: 'Kata "ok"' });
});

test('parseInput CSV melaporkan baris rusak tanpa menghapus data asli', () => {
  const raw = ['tugas,jam,catatan', 'Menulis,2,ok', 'Review,abc', 'Baca,3,ok,extra'].join('\n');
  const result = parseInput(raw, { format: 'csv' });

  assert.equal(result.format, 'csv');
  assert.deepEqual(result.columnTypes, { tugas: 'text', jam: 'number', catatan: 'text' });
  assert.equal(result.totalRows, 3);

  const malformed = issuesBy(result, 'malformed_row');
  assert.equal(malformed.length, 2);
  assert.deepEqual(
    malformed.map((item) => item.rowIndex),
    [1, 2]
  );
  assert.deepEqual(malformed[0].rawValue, ['Review', 'abc']);
  assert.deepEqual(malformed[1].rawValue, ['Baca', '3', 'ok', 'extra']);
  assert.match(malformed[0].message, /Baris 2 memiliki 2 kolom, seharusnya 3 kolom/);

  // Baris 2: sel "catatan" yang hilang tetap dilaporkan kosong; "abc" tidak valid sebagai angka.
  assert.deepEqual(result.rows[1].values, { tugas: 'Review', jam: 'abc', catatan: null });
  assert.deepEqual(result.rows[1].numbers, {});

  // Baris 3: nilai berlebih tidak masuk values, tetapi tetap utuh di raw.
  assert.deepEqual(result.rows[2].values, { tugas: 'Baca', jam: '3', catatan: 'ok' });
  assert.deepEqual(result.rows[2].raw, ['Baca', '3', 'ok', 'extra']);
  assert.deepEqual(result.rows[2].numbers, { jam: 3 });

  assert.deepEqual(
    result.issues.map((item) => `${item.rowIndex}:${item.field}:${item.issueType}`),
    ['1:null:malformed_row', '1:jam:invalid_number', '1:catatan:empty_field', '2:null:malformed_row']
  );
});

test('parseInput CSV melaporkan sel kosong dan angka tidak valid dengan nilai asli dipertahankan', () => {
  const result = parseInput(DIRTY_CSV);

  assert.deepEqual(result.columns, ['tugas', 'jam']);
  assert.deepEqual(result.columnTypes, { tugas: 'text', jam: 'number' });
  assert.equal(result.totalRows, 4);

  const empties = issuesBy(result, 'empty_field');
  const invalids = issuesBy(result, 'invalid_number');
  assert.equal(empties.length, 2);
  assert.equal(invalids.length, 1);

  assert.deepEqual(
    empties.map((item) => [item.rowIndex, item.field, item.rawValue]),
    [
      [1, 'tugas', ''],
      [2, 'jam', ''],
    ]
  );
  assert.equal(invalids[0].rowIndex, 1);
  assert.equal(invalids[0].field, 'jam');
  assert.equal(invalids[0].rawValue, 'abc');
  assert.match(invalids[0].message, /bukan angka yang valid/);
  assert.equal(result.rows[1].values.jam, 'abc', 'nilai asli tidak boleh diubah');
  assert.equal(result.rows[1].values.tugas, '');
  assert.deepEqual(result.rows[1].numbers, {});
  assert.deepEqual(result.rows[0].numbers, { jam: 2 });
  assert.deepEqual(result.rows[3].numbers, { jam: 3 }, 'angka dengan spasi di sekelilingnya tetap terbaca');
});

test('parseInput CSV: header kosong dan ganda diberi nama sementara serta dilaporkan', () => {
  const result = parseInput('nama,,nama\nAni,x,y', { format: 'csv' });

  assert.deepEqual(result.columns, ['nama', 'kolom_2', 'nama_2']);
  assert.deepEqual(result.rows[0].values, { nama: 'Ani', kolom_2: 'x', nama_2: 'y' });

  const headerIssues = result.issues.filter((item) => item.rowIndex === null);
  assert.equal(headerIssues.length, 2);
  assert.deepEqual(
    headerIssues.map((item) => [item.field, item.issueType]),
    [
      ['kolom_2', 'empty_field'],
      ['nama', 'malformed_row'],
    ]
  );
  assert.equal(result.issues.length, 2, 'baris data lengkap tidak menghasilkan masalah tambahan');
});

test('parseInput CSV: file hanya berisi header dilaporkan sebagai format tidak terurai', () => {
  const result = parseInput('nama,jam', { fileName: 'data.csv' });

  assert.equal(result.format, 'csv');
  assert.deepEqual(result.columns, ['nama', 'jam']);
  assert.equal(result.totalRows, 0);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].issueType, 'unparsed_format');
  assert.equal(result.issues[0].rowIndex, null);
});

test('parseInput CSV: tanda kutip tidak ditutup dilaporkan tanpa membuang baris yang terlanjur terbaca', () => {
  const raw = 'nama,catatan\nAni,"belum ditutup\nBudi,ok';
  const result = parseInput(raw, { fileName: 'data.csv' });

  const unparsed = issuesBy(result, 'unparsed_format');
  assert.equal(unparsed.length, 1);
  assert.match(unparsed[0].message, /kutip/);
  assert.equal(result.totalRows, 1, 'baris yang terbaca tidak dihapus diam-diam');
  assert.equal(result.rows[0].values.nama, 'Ani');
});

// ---------------------------------------------------------------------------
// parseInput — JSON
// ---------------------------------------------------------------------------

test('parseInput JSON array objek: gabungan kolom, sel kosong, dan angka tidak valid dilaporkan', () => {
  const raw = JSON.stringify([
    { nama: 'Ani', jam: 2, catatan: 'ok' },
    { nama: 'Budi', jam: null },
    { nama: 'Citra', jam: 'tiga', catatan: { tren: 'naik' } },
  ]);
  const result = parseInput(raw);

  assert.equal(result.format, 'json');
  assert.deepEqual(result.columns, ['nama', 'jam', 'catatan']);
  assert.deepEqual(result.columnTypes, { nama: 'text', jam: 'number', catatan: 'text' });
  assert.equal(result.totalRows, 3);

  assert.deepEqual(result.rows[0].values, { nama: 'Ani', jam: 2, catatan: 'ok' });
  assert.deepEqual(result.rows[0].numbers, { jam: 2 });
  assert.equal('catatan' in result.rows[1].values, false, 'properti yang tidak ada tidak ditambahkan ke values');
  assert.deepEqual(result.rows[2].values.catatan, { tren: 'naik' });
  assert.deepEqual(result.rows[2].numbers, {});

  assert.deepEqual(
    result.issues.map((item) => [item.rowIndex, item.field, item.issueType, item.rawValue]),
    [
      [1, 'jam', 'empty_field', null],
      [1, 'catatan', 'empty_field', null],
      [2, 'jam', 'invalid_number', 'tiga'],
    ]
  );
});

test('parseInput JSON: objek tunggal, array primitif, dan array campuran ditangani', () => {
  const single = parseInput('{"nama":"Ani","jam":2}');
  assert.equal(single.format, 'json');
  assert.equal(single.totalRows, 1);
  assert.deepEqual(single.columns, ['nama', 'jam']);
  assert.deepEqual(single.issues, []);

  const primitives = parseInput('[10, 20, 30]');
  assert.deepEqual(primitives.columns, ['nilai']);
  assert.deepEqual(primitives.columnTypes, { nilai: 'number' });
  assert.deepEqual(
    primitives.rows.map((row) => row.numbers.nilai),
    [10, 20, 30]
  );
  assert.deepEqual(primitives.issues, []);

  const mixed = parseInput(JSON.stringify([{ nama: 'Ani', jam: 2 }, 'rusak', { nama: 'Budi', jam: 3 }]));
  assert.equal(mixed.totalRows, 3);
  assert.equal(mixed.issues.length, 1, 'baris rusak tidak memicu banjir empty_field');
  assert.equal(mixed.issues[0].rowIndex, 1);
  assert.equal(mixed.issues[0].issueType, 'malformed_row');
  assert.equal(mixed.issues[0].rawValue, 'rusak');
  assert.deepEqual(mixed.rows[1], { rowIndex: 1, raw: 'rusak', values: {}, numbers: {} });
  assert.deepEqual(getCleanRows(mixed).map((row) => row.rowIndex), [0, 2]);
});

test('parseInput JSON tidak valid, kosong, atau tanpa properti dilaporkan sebagai unparsed_format', () => {
  const broken = parseInput('{nama: Ani}');
  assert.equal(broken.format, 'json');
  assert.equal(broken.totalRows, 0);
  assert.equal(broken.issues.length, 1);
  assert.equal(broken.issues[0].issueType, 'unparsed_format');
  assert.match(broken.issues[0].message, /JSON tidak valid/);

  const emptyArray = parseInput('[]', { format: 'json' });
  assert.equal(emptyArray.totalRows, 0);
  assert.equal(emptyArray.issues[0].issueType, 'unparsed_format');

  const emptyObjects = parseInput('[{}]', { format: 'json' });
  assert.equal(emptyObjects.totalRows, 0);
  assert.equal(emptyObjects.issues[0].issueType, 'unparsed_format');

  const nestedArrays = parseInput('[[1,2],[3,4]]', { format: 'json' });
  assert.equal(nestedArrays.totalRows, 0);
  assert.equal(nestedArrays.issues[0].issueType, 'unparsed_format');
});

// ---------------------------------------------------------------------------
// parseInput — lines
// ---------------------------------------------------------------------------

test('parseInput teks baris/log: baris kosong dilewati, baris lain menjadi kolom teks', () => {
  const result = parseInput('Belajar matematika\nOlahraga pagi\n\n   \nBaca buku');

  assert.equal(result.format, 'lines');
  assert.deepEqual(result.columns, ['teks']);
  assert.deepEqual(result.columnTypes, { teks: 'text' });
  assert.equal(result.totalRows, 3);
  assert.deepEqual(
    result.rows.map((row) => row.values.teks),
    ['Belajar matematika', 'Olahraga pagi', 'Baca buku']
  );
  assert.deepEqual(
    result.rows.map((row) => row.rowIndex),
    [0, 1, 2]
  );
  assert.deepEqual(result.issues, []);
});

test('parseInput teks satu baris ber-koma tetap diperlakukan sebagai lines, bukan CSV', () => {
  const result = parseInput('Belajar, 2 jam');
  assert.equal(result.format, 'lines');
  assert.deepEqual(result.columns, ['teks']);
  assert.equal(result.rows[0].values.teks, 'Belajar, 2 jam');
});

test('parseInput file .log ber-koma tetap lines', () => {
  const result = parseInput('2026-01-01,INFO,ok\n2026-01-02,WARN,retry', { fileName: 'app.log' });
  assert.equal(result.format, 'lines');
  assert.equal(result.totalRows, 2);
  assert.deepEqual(result.issues, []);
});

// ---------------------------------------------------------------------------
// Tipe kolom & override
// ---------------------------------------------------------------------------

test('tipe kolom otomatis: campuran angka dan non-angka seimbang dianggap numerik, non-angka dilaporkan', () => {
  const result = parseInput('kode,nilai\nA,10\nB,20\nC,30');

  // "kode" berisi A, B, C -> teks; "nilai" numerik.
  assert.deepEqual(result.columnTypes, { kode: 'text', nilai: 'number' });

  const tie = parseInput('campur\n10\nhalo', { format: 'csv' });
  assert.equal(tie.columnTypes.campur, 'number');
  assert.equal(tie.issues.length, 1);
  assert.equal(tie.issues[0].issueType, 'invalid_number');
  assert.equal(tie.issues[0].rawValue, 'halo');
});

test('override columnTypes memaksa kolom numerik/teks sesuai kebutuhan', () => {
  const forcedNumber = parseInput('kode,nilai\nA,10\nB,20', { columnTypes: { kode: 'number' } });
  assert.deepEqual(forcedNumber.columnTypes, { kode: 'number', nilai: 'number' });
  assert.equal(issuesBy(forcedNumber, 'invalid_number').length, 2);
  assert.deepEqual(
    issuesBy(forcedNumber, 'invalid_number').map((item) => item.rawValue),
    ['A', 'B']
  );
  assert.deepEqual(forcedNumber.rows[0].numbers, { nilai: 10 }, 'kode tidak mendapat angka');

  const forcedText = parseInput('nilai\n10\n20', { format: 'csv', columnTypes: { nilai: 'text' } });
  assert.equal(forcedText.columnTypes.nilai, 'text');
  assert.deepEqual(forcedText.issues, []);
  assert.deepEqual(forcedText.rows[0].numbers, {});
  assert.equal(forcedText.rows[0].values.nilai, '10');
});

// ---------------------------------------------------------------------------
// Issue reporter: summarizeIssues, clean rows, action options, formatIssueReport
// ---------------------------------------------------------------------------

test('summarizeIssues menghitung total, per jenis, baris terdampak, dan baris bersih', () => {
  const issues = [
    { rowIndex: 2, field: 'a', issueType: 'invalid_number' },
    { rowIndex: 0, field: 'b', issueType: 'empty_field' },
    { rowIndex: 2, field: 'c', issueType: 'empty_field' },
    { rowIndex: null, field: null, issueType: 'unparsed_format' },
  ];
  const summary = summarizeIssues(issues, 4);

  assert.equal(summary.total, 4);
  assert.deepEqual(summary.byType, {
    empty_field: 2,
    invalid_number: 1,
    malformed_row: 0,
    unparsed_format: 1,
  });
  assert.deepEqual(summary.affectedRows, [0, 2]);
  assert.equal(summary.affectedRowCount, 2);
  assert.equal(summary.cleanRowCount, 2);

  assert.deepEqual(summarizeIssues([], 0), {
    total: 0,
    byType: { empty_field: 0, invalid_number: 0, malformed_row: 0, unparsed_format: 0 },
    affectedRows: [],
    affectedRowCount: 0,
    cleanRowCount: 0,
  });
  assert.equal(summarizeIssues(issues, 1).cleanRowCount, 0, 'baris bersih tidak pernah negatif');
  throwsCode(() => summarizeIssues('bukan-array', 3), 'INVALID_DATA');
});

test('getCleanRows dan getProblemRows memisahkan baris bermasalah dari data yang sudah di-parse', () => {
  const result = parseInput(DIRTY_CSV);

  assert.deepEqual(getCleanRows(result).map((row) => row.rowIndex), [0, 3]);
  assert.deepEqual(getProblemRows(result).map((row) => row.rowIndex), [1, 2]);
  assert.equal(getCleanRows(result)[0], result.rows[0], 'baris bersih adalah referensi baris asli, bukan salinan');

  throwsCode(() => getCleanRows(null), 'INVALID_DATA');
  throwsCode(() => getProblemRows({}), 'INVALID_DATA');
});

test('getActionOptions: data bersih langsung bisa diproses; data bermasalah wajib ditinjau dulu', () => {
  const clean = parseInput(CLEAN_CSV);
  assert.deepEqual(
    getActionOptions(clean).map((option) => option.id),
    ['process', 'cancel']
  );

  const dirty = parseInput(DIRTY_CSV);
  const dirtyOptions = getActionOptions(dirty);
  assert.deepEqual(
    dirtyOptions.map((option) => option.id),
    ['review_issues', 'process_valid_only', 'cancel']
  );
  assert.match(dirtyOptions[1].label, /2 baris yang valid/);

  // Tanpa baris bersih (mis. hanya header / format gagal), opsi proses tidak ditawarkan.
  const headerOnly = parseInput('nama,jam', { format: 'csv' });
  assert.deepEqual(
    getActionOptions(headerOnly).map((option) => option.id),
    ['review_issues', 'cancel']
  );

  const brokenJson = parseInput('{rusak');
  assert.deepEqual(
    getActionOptions(brokenJson).map((option) => option.id),
    ['review_issues', 'cancel']
  );
  throwsCode(() => getActionOptions(undefined), 'INVALID_DATA');
});

test('formatIssueReport: data bersih, laporan lengkap, dan pembatasan jumlah baris', () => {
  assert.equal(formatIssueReport(parseInput(CLEAN_CSV)), 'Tidak ditemukan masalah data. Data siap diolah.');

  const dirty = parseInput(DIRTY_CSV);
  const report = formatIssueReport(dirty);
  assert.match(report, /3 masalah ditemukan/);
  assert.match(report, /tidak diubah atau dihapus/);
  assert.match(report, /\[Baris 2, kolom "tugas"\]/);
  assert.match(report, /\[Baris 2, kolom "jam"\]/);
  assert.match(report, /\[Baris 3, kolom "jam"\]/);
  assert.match(report, /Tinjau laporan ini sebelum memproses atau mengunduh data\./);

  const truncated = formatIssueReport(dirty, { maxLines: 1 });
  assert.match(truncated, /dan 2 masalah lainnya/);
  assert.equal(truncated.split('\n').length, 4);
});

// ---------------------------------------------------------------------------
// searchRows
// ---------------------------------------------------------------------------

test('searchRows mencari lintas kolom tanpa peka huruf besar/kecil dan melaporkan kolom yang cocok', () => {
  const parsed = parseInput('nama,kota,nilai\nAni Bandung,bandung,10\nBudi,Jakarta,20\nCitra,Bandung,30');

  const lower = searchRows(parsed.rows, 'bandung');
  assert.deepEqual(
    lower.map((match) => [match.rowIndex, match.matchedFields]),
    [
      [0, ['nama', 'kota']],
      [2, ['kota']],
    ]
  );
  assert.equal(lower[0].row, parsed.rows[0]);

  const exactCase = searchRows(parsed.rows, 'Bandung', { caseSensitive: true });
  assert.deepEqual(
    exactCase.map((match) => [match.rowIndex, match.matchedFields]),
    [
      [0, ['nama']],
      [2, ['kota']],
    ]
  );

  const byField = searchRows(parsed.rows, 'bandung', { fields: ['kota'] });
  assert.deepEqual(
    byField.map((match) => match.matchedFields),
    [['kota'], ['kota']]
  );
});

test('searchRows mencocokkan angka dan menolak query/daftar baris yang tidak valid', () => {
  const parsed = parseInput(CLEAN_CSV);

  const numeric = searchRows(parsed.rows, '20');
  assert.deepEqual(numeric, []);

  const four = searchRows(parsed.rows, '4');
  assert.equal(four.length, 1);
  assert.equal(four[0].rowIndex, 1);
  assert.deepEqual(four[0].matchedFields, ['jam']);

  assert.deepEqual(searchRows(parsed.rows, '   '), []);
  throwsCode(() => searchRows(parsed.rows, 20), 'INVALID_QUERY');
  throwsCode(() => searchRows(parsed.rows, 'a', { fields: 'nama' }), 'INVALID_QUERY');
  throwsCode(() => searchRows('bukan-array', 'a'), 'INVALID_DATA');
});

test('searchRows tidak memutasi data baris', () => {
  const parsed = parseInput(CLEAN_CSV);
  const before = JSON.stringify(parsed.rows);
  searchRows(parsed.rows, 'ani');
  searchRows(parsed.rows, 'Menulis', { fields: ['tugas'] });
  assert.equal(JSON.stringify(parsed.rows), before);
});

// ---------------------------------------------------------------------------
// reviewData
// ---------------------------------------------------------------------------

const REVIEW_ROWS = [
  ['Senin', 10, 'selesai'],
  ['Selasa', 11, 'selesai'],
  ['Rabu', 12, 'proses'],
  ['Kamis', 11, 'selesai'],
  ['Jumat', 10, 'batal'],
  ['Sabtu', 12, 'selesai'],
  ['Minggu', 11, 'proses'],
  ['Senin', 10, 'selesai'],
  ['Selasa', 12, 'batal'],
  ['Rabu', 11, 'proses'],
  ['Kamis', 50, 'selesai'],
];
const REVIEW_CSV = ['hari,menit,status', ...REVIEW_ROWS.map((row) => row.join(','))].join('\n');

test('reviewData data bersih: kelengkapan, statistik numerik, distribusi, teks tersering, dan interpretasi', () => {
  const parsed = parseInput(REVIEW_CSV);
  assert.deepEqual(parsed.issues, []);

  const review = reviewData(parsed);
  assert.equal(review.rowCount, 11);
  assert.equal(review.columnCount, 3);
  assert.equal(review.totalCells, 33);
  assert.equal(review.filledCells, 33);
  assert.equal(review.emptyCells, 0);
  assert.equal(review.completeness, 1);
  assert.equal(review.issues.total, 0);

  const [hari, menit, status] = review.columns;

  assert.equal(menit.name, 'menit');
  assert.equal(menit.type, 'number');
  assert.equal(menit.filled, 11);
  assert.equal(menit.empty, 0);
  assert.equal(menit.validCount, 11);
  assert.equal(menit.invalidCount, 0);
  assert.equal(menit.uniqueCount, 4);
  assert.equal(menit.sum, 160);
  assert.ok(Math.abs(menit.mean - 160 / 11) < 1e-9);
  assert.equal(menit.median, 11);
  assert.equal(menit.min, 10);
  assert.equal(menit.max, 50);
  assert.equal(menit.q1, 10);
  assert.equal(menit.q3, 12);
  assert.deepEqual(menit.outliers, [50]);
  assert.equal(menit.histogram.length, 5);
  assert.equal(menit.histogram.reduce((total, bucket) => total + bucket.count, 0), 11);
  assert.equal(menit.histogram[0].from, 10);
  assert.equal(menit.histogram.at(-1).to, 50);
  assert.equal(menit.histogram.at(-1).count, 1);
  assert.deepEqual(menit.topValues, []);

  assert.equal(status.type, 'text');
  assert.equal(status.uniqueCount, 3);
  assert.deepEqual(status.topValues[0], { value: 'selesai', count: 6, percent: 6 / 11 });
  assert.equal(status.topValues[1].value, 'proses');
  assert.equal(status.topValues[2].value, 'batal');
  assert.deepEqual(status.histogram, []);
  assert.equal(status.mean, null);

  assert.equal(hari.type, 'text');
  assert.equal(hari.uniqueCount, 7);
  assert.equal(hari.topValues[0].count, 2);
  assert.equal(hari.topValues.length, 5);

  assert.match(review.interpretation, /Data berisi 11 baris dan 3 kolom\./);
  assert.match(review.interpretation, /Semua sel terisi lengkap \(kelengkapan 100%\)\./);
  assert.match(review.interpretation, /Kolom "menit" \(numerik\): rata-rata 14,55, median 11, rentang 10–50\./);
  assert.match(review.interpretation, /Ada 1 nilai menonjol \(50\)\./);
  assert.match(review.interpretation, /Kolom "status" \(teks\): 3 nilai unik; nilai tersering "selesai" \(6 kali, 55%\)\./);
  assert.match(review.interpretation, /Tidak ditemukan masalah data; data siap diolah\./);
});

test('reviewData data bermasalah: kelengkapan terhitung, masalah dirangkum, dan interpretasi memperingatkan', () => {
  const parsed = parseInput(DIRTY_CSV);
  const review = reviewData(parsed);

  assert.equal(review.rowCount, 4);
  assert.equal(review.columnCount, 2);
  assert.equal(review.totalCells, 8);
  assert.equal(review.filledCells, 6);
  assert.equal(review.emptyCells, 2);
  assert.equal(review.completeness, 0.75);

  const [tugas, jam] = review.columns;
  assert.equal(tugas.filled, 3);
  assert.equal(tugas.empty, 1);
  assert.equal(tugas.uniqueCount, 3);
  assert.equal(tugas.topValues[0].count, 1);

  assert.equal(jam.type, 'number');
  assert.equal(jam.filled, 3);
  assert.equal(jam.validCount, 2);
  assert.equal(jam.invalidCount, 1);
  assert.equal(jam.mean, 2.5);
  assert.equal(jam.median, 2.5);
  assert.equal(jam.min, 2);
  assert.equal(jam.max, 3);
  assert.deepEqual(jam.outliers, []);
  assert.equal(jam.histogram.reduce((total, bucket) => total + bucket.count, 0), 2);

  assert.deepEqual(review.issues, summarizeIssues(parsed.issues, parsed.totalRows));
  assert.equal(review.issues.total, 3);

  assert.match(review.interpretation, /Kelengkapan data 75%: 2 dari 8 sel kosong\./);
  assert.match(review.interpretation, /1 nilai bukan angka valid dan belum dihitung\./);
  assert.match(review.interpretation, /Masih ada 3 masalah data \(2 sel kosong, 1 angka tidak valid\)\./);
  assert.match(review.interpretation, /Tinjau laporan masalah sebelum data diolah atau diunduh\./);
});

test('reviewData tanpa baris data dan kolom seluruhnya kosong ditangani tanpa error', () => {
  const headerOnly = parseInput('nama,jam', { format: 'csv' });
  const review = reviewData(headerOnly);

  assert.equal(review.rowCount, 0);
  assert.equal(review.totalCells, 0);
  assert.equal(review.completeness, 1);
  assert.equal(review.issues.total, 1);
  assert.match(review.interpretation, /Belum ada baris data yang dapat dianalisis\./);
  assert.match(review.interpretation, /Kolom "nama" seluruhnya kosong\./);
  assert.match(review.interpretation, /Kolom "jam" seluruhnya kosong\./);

  const emptyColumn = reviewData(parseInput('a,b\n1,\n2,'));
  const columnB = emptyColumn.columns[1];
  assert.equal(columnB.filled, 0);
  assert.equal(columnB.empty, 2);
  assert.deepEqual(columnB.topValues, []);
  assert.match(emptyColumn.interpretation, /Kolom "b" seluruhnya kosong\./);
  assert.match(emptyColumn.interpretation, /Kelengkapan data 50%: 2 dari 4 sel kosong\./);
});

test('reviewData mengabaikan nilai tidak valid pada statistik dan menandai kolom numerik tanpa angka valid', () => {
  const forced = parseInput('kode\nA\nB', { format: 'csv', columnTypes: { kode: 'number' } });
  const review = reviewData(forced);
  const [kode] = review.columns;

  assert.equal(kode.type, 'number');
  assert.equal(kode.filled, 2);
  assert.equal(kode.validCount, 0);
  assert.equal(kode.invalidCount, 2);
  assert.equal(kode.mean, null);
  assert.deepEqual(kode.outliers, []);
  assert.match(review.interpretation, /Kolom "kode" ditandai numerik tetapi tidak memiliki angka valid\./);
});

test('reviewData menolak hasil parsing yang tidak valid dan mengenali hasil bawaan (default)', () => {
  for (const bad of [null, undefined, {}, { columns: [], rows: [] }]) {
    throwsCode(() => reviewData(bad), 'INVALID_DATA');
  }

  const parsed = parseInput(CLEAN_CSV);
  const withoutTypes = { ...parsed };
  delete withoutTypes.columnTypes;
  const review = reviewData(withoutTypes);
  assert.equal(review.columns.every((column) => column.type === 'text'), true);
});

test('DataProcessorError membawa name, code, dan pesan', () => {
  const error = new DataProcessorError('CONTOH', 'Pesan contoh.');
  assert.equal(error.name, 'DataProcessorError');
  assert.equal(error.code, 'CONTOH');
  assert.equal(error.message, 'Pesan contoh.');
  assert.ok(error instanceof Error);
});
