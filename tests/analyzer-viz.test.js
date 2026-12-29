import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AnalyzerError,
  buildMultiSessionSummary,
  buildRoomSummary,
  buildSessionSummary,
  closeSessionWithSummary,
  formatNumberId,
  renderChartSvg,
} from '../src/analyzer-viz.js';
import { parseInput } from '../src/data-processor.js';
import {
  SessionEngineError,
  appendEntry,
  createRoom,
  getActiveSession,
  startSession,
} from '../src/session-engine.js';

const T0 = '2026-01-01T08:00:00.000Z';
const T1 = '2026-01-01T09:00:00.000Z';
const T2 = '2026-01-01T10:00:00.000Z';
const T3 = '2026-01-01T11:00:00.000Z';

const TASKS_CSV = ['nama,tugas,jam', 'Ani,Menulis,2', 'Budi,Review,4', 'Citra,Menulis,3'].join('\n');
const TASKS_CSV_2 = ['nama,tugas,jam', 'Dina,Review,5', 'Eka,Menulis,1'].join('\n');

function entry(raw, options) {
  return {
    id: 'entry',
    createdAt: T0,
    source: 'text',
    fileName: options?.fileName ?? null,
    rawText: raw,
    parsed: parseInput(raw, options),
  };
}

function makeSession(code, entries, extra = {}) {
  return {
    sessionId: `ses-${code}`,
    code,
    roomId: 'room-1',
    status: 'closed',
    startedAt: T0,
    endedAt: T1,
    entries,
    summarySnapshot: null,
    ...extra,
  };
}

function throwsAnalyzer(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AnalyzerError, `error harus AnalyzerError, dapat: ${error}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    return true;
  });
}

function throwsEngine(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SessionEngineError, `error harus SessionEngineError, dapat: ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

// ---------------------------------------------------------------------------
// formatNumberId
// ---------------------------------------------------------------------------

test('formatNumberId memformat angka gaya Indonesia dan menangani nilai tidak valid', () => {
  assert.equal(formatNumberId(1234.567), '1.234,57');
  assert.equal(formatNumberId(2.5), '2,5');
  assert.equal(formatNumberId(160), '160');
  assert.equal(formatNumberId(0), '0');
  assert.equal(formatNumberId(null), '-');
  assert.equal(formatNumberId(Number.NaN), '-');
  assert.equal(formatNumberId(Number.POSITIVE_INFINITY), '-');
  assert.equal(formatNumberId('12'), '-');
});

// ---------------------------------------------------------------------------
// buildSessionSummary
// ---------------------------------------------------------------------------

test('buildSessionSummary menghasilkan snapshot lengkap: review, diagram, dan interpretasi', () => {
  const session = makeSession('S-01', [entry(TASKS_CSV)]);
  const snapshot = buildSessionSummary(session, { generatedAt: T1 });

  assert.equal(snapshot.kind, 'session_summary');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.scope, 'session');
  assert.equal(snapshot.label, 'S-01');
  assert.equal(snapshot.title, 'Rangkuman Sesi S-01');
  assert.deepEqual(snapshot.sessionCodes, ['S-01']);
  assert.equal(snapshot.generatedAt, T1);
  assert.equal(snapshot.entryCount, 1);
  assert.equal(snapshot.skippedEntryCount, 0);
  assert.equal(snapshot.rowCount, 3);
  assert.equal(snapshot.columnCount, 3);

  assert.equal(snapshot.review.rowCount, 3);
  assert.equal(snapshot.review.completeness, 1);
  assert.match(snapshot.review.interpretation, /Tidak ditemukan masalah data/);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'snapshot harus aman untuk JSON/localStorage');

  // Diagram: kelengkapan (donut) + satu diagram per kolom yang layak.
  assert.equal(snapshot.charts.length, 4);
  assert.deepEqual(snapshot.charts[0], {
    id: 'chart-completeness',
    type: 'donut',
    title: 'Kelengkapan data',
    labels: ['Terisi', 'Kosong'],
    values: [9, 0],
    unit: 'sel',
    meta: { kind: 'completeness', percent: 100 },
  });
  assert.deepEqual(snapshot.charts[1], {
    id: 'chart-col-1',
    type: 'bar',
    title: 'Nilai tersering "nama"',
    labels: ['Ani', 'Budi', 'Citra'],
    values: [1, 1, 1],
    unit: 'baris',
    meta: { kind: 'top_values', column: 'nama' },
  });
  assert.deepEqual(snapshot.charts[2], {
    id: 'chart-col-2',
    type: 'bar',
    title: 'Nilai tersering "tugas"',
    labels: ['Menulis', 'Review'],
    values: [2, 1],
    unit: 'baris',
    meta: { kind: 'top_values', column: 'tugas' },
  });
  assert.deepEqual(snapshot.charts[3], {
    id: 'chart-col-3',
    type: 'bar',
    title: 'Distribusi "jam"',
    labels: ['2–2,67', '2,67–3,33', '3,33–4'],
    values: [1, 1, 1],
    unit: 'baris',
    meta: { kind: 'histogram', column: 'jam' },
  });
});

test('buildSessionSummary membatasi jumlah diagram kolom dan memakai waktu sekarang secara bawaan', () => {
  const session = makeSession('S-01', [entry(TASKS_CSV)]);

  const none = buildSessionSummary(session, { maxColumnCharts: 0 });
  assert.deepEqual(
    none.charts.map((chart) => chart.id),
    ['chart-completeness']
  );
  assert.ok(!Number.isNaN(Date.parse(none.generatedAt)));

  const one = buildSessionSummary(session, { maxColumnCharts: 1 });
  assert.deepEqual(
    one.charts.map((chart) => chart.id),
    ['chart-completeness', 'chart-col-1']
  );

  const invalid = buildSessionSummary(session, { maxColumnCharts: -3 });
  assert.equal(invalid.charts.length, 4, 'nilai tidak valid kembali ke bawaan 4');
});

test('buildSessionSummary pada sesi tanpa entri tetap menghasilkan snapshot yang aman', () => {
  const snapshot = buildSessionSummary(makeSession('S-01', []), { generatedAt: T1 });

  assert.equal(snapshot.rowCount, 0);
  assert.equal(snapshot.columnCount, 0);
  assert.equal(snapshot.entryCount, 0);
  assert.deepEqual(snapshot.charts, []);
  assert.match(snapshot.review.interpretation, /Belum ada baris data yang dapat dianalisis\./);
  assert.equal(snapshot.title, 'Rangkuman Sesi S-01');

  throwsAnalyzer(() => buildSessionSummary(null), 'INVALID_SESSION');
  throwsAnalyzer(() => buildSessionSummary({}), 'INVALID_SESSION');
  throwsAnalyzer(() => buildSessionSummary({ code: 'S-01' }), 'INVALID_SESSION');
});

test('buildSessionSummary menggabungkan beberapa entri dan memetakan indeks masalah ke baris global', () => {
  const session = makeSession('S-01', [
    entry('tugas,jam\nA,1\n,2'), // masalah: baris lokal 0, kolom tugas
    entry('tugas,jam\nB,x\nC,4'), // masalah: baris lokal 1, kolom jam
  ]);
  const snapshot = buildSessionSummary(session, { generatedAt: T1 });

  assert.equal(snapshot.entryCount, 2);
  assert.equal(snapshot.rowCount, 4);
  assert.equal(snapshot.review.rowCount, 4);

  assert.equal(snapshot.review.issues.total, 2);
  // Entri 1: masalah di baris lokal 1 -> global 1. Entri 2: masalah di baris lokal 0 -> global 2.
  assert.deepEqual(snapshot.review.issues.affectedRows, [1, 2]);
  assert.equal(snapshot.review.issues.byType.empty_field, 1);
  assert.equal(snapshot.review.issues.byType.invalid_number, 1);
  assert.equal(snapshot.review.issues.cleanRowCount, 2);

  assert.equal(snapshot.review.filledCells, 7);
  assert.equal(snapshot.review.emptyCells, 1);
  assert.equal(snapshot.review.completeness, 7 / 8);
  assert.deepEqual(snapshot.charts[0].values, [7, 1]);
  assert.equal(snapshot.charts[0].meta.percent, 88);

  const jam = snapshot.review.columns.find((column) => column.name === 'jam');
  assert.equal(jam.type, 'number');
  assert.equal(jam.validCount, 3);
  assert.equal(jam.invalidCount, 1);
  assert.match(snapshot.review.interpretation, /Masih ada 2 masalah data/);
});

test('buildSessionSummary menggabungkan kolom lintas entri dan memilih tipe kolom secara konservatif', () => {
  const mixedColumns = buildSessionSummary(
    makeSession('S-01', [entry('a,b\n1,2\n3,4'), entry('b,c\n5,halo')]),
    { generatedAt: T1 }
  );
  assert.equal(mixedColumns.columnCount, 3);
  assert.deepEqual(
    mixedColumns.review.columns.map((column) => [column.name, column.type, column.filled]),
    [
      ['a', 'number', 2],
      ['b', 'number', 3],
      ['c', 'text', 1],
    ]
  );
  assert.equal(mixedColumns.review.rowCount, 3);

  const mixedTypes = buildSessionSummary(
    makeSession('S-01', [
      entry('nilai\n1\n2', { format: 'csv' }),
      entry('nilai\nabc\ndef', { format: 'csv' }),
    ]),
    { generatedAt: T1 }
  );
  const [nilai] = mixedTypes.review.columns;
  assert.equal(nilai.type, 'text', 'kolom dengan tipe bercampur diperlakukan sebagai teks');
  assert.equal(nilai.uniqueCount, 4);
  assert.equal(mixedTypes.charts[1].title, 'Nilai tersering "nilai"');
});

test('buildSessionSummary mengenali berbagai bentuk entri dan melewati entri tidak dikenal', () => {
  const session = makeSession('S-01', [
    'a,b\n1,2',
    parseInput('x,y\n3,4'),
    { rawText: 'p,q\n5,6', fileName: 'data.csv' },
    42,
    null,
    { foo: 'bar' },
  ]);
  const snapshot = buildSessionSummary(session, { generatedAt: T1 });

  assert.equal(snapshot.entryCount, 6);
  assert.equal(snapshot.skippedEntryCount, 3);
  assert.equal(snapshot.rowCount, 3);
  assert.equal(snapshot.columnCount, 6);
  assert.deepEqual(
    snapshot.review.columns.map((column) => column.name),
    ['a', 'b', 'x', 'y', 'p', 'q']
  );
  assert.equal(snapshot.review.issues.total, 0);
});

// ---------------------------------------------------------------------------
// buildMultiSessionSummary
// ---------------------------------------------------------------------------

test('buildMultiSessionSummary menggabungkan beberapa sesi dan memberi judul sesuai cakupan', () => {
  const s1 = makeSession('S-01', [entry(TASKS_CSV)]);
  const s2 = makeSession('S-02', [entry(TASKS_CSV_2)]);

  const summary = buildMultiSessionSummary([s1, s2], { generatedAt: T1 });
  assert.equal(summary.kind, 'multi_session_summary');
  assert.equal(summary.scope, 'sessions');
  assert.equal(summary.label, 'S-01, S-02');
  assert.equal(summary.title, 'Rangkuman Lintas Sesi S-01, S-02');
  assert.deepEqual(summary.sessionCodes, ['S-01', 'S-02']);
  assert.equal(summary.entryCount, 2);
  assert.equal(summary.rowCount, 5);
  assert.equal(summary.columnCount, 3);

  const jam = summary.review.columns.find((column) => column.name === 'jam');
  assert.equal(jam.sum, 15);
  assert.equal(jam.mean, 3);
  assert.equal(jam.median, 3);
  assert.equal(jam.min, 1);
  assert.equal(jam.max, 5);
  assert.equal(summary.review.completeness, 1);

  const range = buildMultiSessionSummary([s1, s2], {
    label: 'S-01..S-02',
    scope: 'range',
    generatedAt: T1,
  });
  assert.equal(range.scope, 'range');
  assert.equal(range.label, 'S-01..S-02');
  assert.equal(range.title, 'Rangkuman Rentang Sesi S-01..S-02');
  assert.equal(range.kind, 'multi_session_summary');

  const single = buildMultiSessionSummary([s1], {
    label: 'S-01',
    scope: 'single',
    generatedAt: T1,
  });
  assert.equal(single.kind, 'session_summary');
  assert.equal(single.title, 'Rangkuman Sesi S-01');
});

test('buildMultiSessionSummary menolak daftar sesi kosong atau sesi tidak valid', () => {
  throwsAnalyzer(() => buildMultiSessionSummary([]), 'INVALID_SESSIONS');
  throwsAnalyzer(() => buildMultiSessionSummary(null), 'INVALID_SESSIONS');
  throwsAnalyzer(() => buildMultiSessionSummary([{}]), 'INVALID_SESSION');
  throwsAnalyzer(() => buildMultiSessionSummary([null]), 'INVALID_SESSION');
  throwsAnalyzer(() => buildMultiSessionSummary([makeSession('S-01', []), {}]), 'INVALID_SESSION');
});

// ---------------------------------------------------------------------------
// Integrasi session-engine: closeSessionWithSummary + buildRoomSummary
// ---------------------------------------------------------------------------

function buildRoomWithSessions() {
  let room = createRoom({ id: 'room-1', title: 'Daftar Tugas', topicType: 'tasks', createdAt: T0 });

  room = startSession(room, { startedAt: T0 });
  room = appendEntry(room, entry(TASKS_CSV));
  room = closeSessionWithSummary(room, getActiveSession(room).sessionId, {
    endedAt: T1,
    generatedAt: T1,
  }).room;

  room = startSession(room, { startedAt: T1 });
  room = appendEntry(room, entry(TASKS_CSV_2));
  room = closeSessionWithSummary(room, getActiveSession(room).sessionId, {
    endedAt: T2,
    generatedAt: T2,
  }).room;

  room = startSession(room, { startedAt: T2 });
  room = appendEntry(room, entry('nama,tugas,jam\nFajar,Review,9'));
  return room;
}

test('closeSessionWithSummary menutup sesi, menyimpan snapshot, dan tidak memutasi room lama', () => {
  let room = createRoom({ id: 'room-1', title: 'Daftar Tugas', topicType: 'tasks', createdAt: T0 });
  room = startSession(room, { startedAt: T0 });
  const active = getActiveSession(room);
  room = appendEntry(room, entry(TASKS_CSV));

  const result = closeSessionWithSummary(room, active.sessionId, { endedAt: T1, generatedAt: T1 });

  assert.notEqual(result.room, room);
  assert.equal(room.sessions[0].status, 'active', 'room lama tetap utuh');
  assert.equal(room.sessions[0].summarySnapshot, null);

  const closedSession = result.room.sessions[0];
  assert.equal(closedSession.status, 'closed');
  assert.equal(closedSession.endedAt, T1);
  assert.equal(closedSession.summarySnapshot, result.snapshot, 'snapshot disimpan apa adanya di sesi');
  assert.equal(result.snapshot.kind, 'session_summary');
  assert.equal(result.snapshot.generatedAt, T1);
  assert.equal(result.snapshot.rowCount, 3);
  assert.equal(result.snapshot.charts.length, 4);

  const next = startSession(result.room, { startedAt: T1 });
  assert.equal(getActiveSession(next).code, 'S-02');
});

test('closeSessionWithSummary memakai endedAt sebagai generatedAt bawaan', () => {
  let room = createRoom({ id: 'room-1', title: 'Daftar Tugas', createdAt: T0 });
  room = startSession(room, { startedAt: T0 });
  const active = getActiveSession(room);

  const result = closeSessionWithSummary(room, active.sessionId);

  assert.ok(!Number.isNaN(Date.parse(result.snapshot.generatedAt)));
  assert.equal(result.snapshot.generatedAt, result.room.sessions[0].endedAt);
  assert.equal(result.snapshot.rowCount, 0);
  assert.deepEqual(result.snapshot.charts, []);
});

test('closeSessionWithSummary meneruskan error session-engine untuk sesi tidak aktif/tidak dikenal/room rusak', () => {
  const room = buildRoomWithSessions();
  const closedSessionId = room.sessions[0].sessionId;

  throwsEngine(() => closeSessionWithSummary(room, closedSessionId), 'SESSION_NOT_ACTIVE');
  throwsEngine(() => closeSessionWithSummary(room, 'sesi-tidak-ada'), 'SESSION_NOT_FOUND');
  throwsEngine(() => closeSessionWithSummary(null, 'sesi-1'), 'INVALID_ROOM');
  throwsEngine(() => closeSessionWithSummary({}, 'sesi-1'), 'INVALID_ROOM');
});

test('buildRoomSummary memilih sesi tertutup sesuai selector dan melewati sesi aktif', () => {
  const room = buildRoomWithSessions();

  const all = buildRoomSummary(room, 'all', { generatedAt: T3 });
  assert.equal(all.scope, 'all');
  assert.equal(all.label, 'Semua sesi');
  assert.equal(all.title, 'Rangkuman Semua Sesi');
  assert.equal(all.kind, 'multi_session_summary');
  assert.deepEqual(all.sessionCodes, ['S-01', 'S-02'], 'S-03 yang masih aktif tidak ikut');
  assert.equal(all.entryCount, 2);
  assert.equal(all.rowCount, 5);
  const jamAll = all.review.columns.find((column) => column.name === 'jam');
  assert.equal(jamAll.sum, 15, 'nilai 9 dari sesi aktif tidak boleh ikut terhitung');
  assert.equal(jamAll.mean, 3);

  const defaultSelector = buildRoomSummary(room, undefined, { generatedAt: T3 });
  assert.deepEqual(defaultSelector.sessionCodes, ['S-01', 'S-02']);

  const range = buildRoomSummary(room, 'S-01..S-02', { generatedAt: T3 });
  assert.equal(range.scope, 'range');
  assert.equal(range.label, 'S-01..S-02');
  assert.equal(range.title, 'Rangkuman Rentang Sesi S-01..S-02');
  assert.equal(range.kind, 'multi_session_summary');
  assert.deepEqual(range.sessionCodes, ['S-01', 'S-02']);
  assert.equal(range.rowCount, 5);

  const rangeNorm = buildRoomSummary(room, ' s-2 .. S-3 ', { generatedAt: T3 });
  assert.equal(rangeNorm.label, 'S-02..S-03');
  assert.equal(rangeNorm.title, 'Rangkuman Rentang Sesi S-02..S-03');
  assert.deepEqual(rangeNorm.sessionCodes, ['S-02'], 'S-03 aktif dilewati dalam rentang');
  assert.equal(rangeNorm.rowCount, 2);

  const rangeObject = buildRoomSummary(room, { mode: 'range', from: 'S-01', to: 'S-02' }, { generatedAt: T3 });
  assert.equal(rangeObject.label, 'S-01..S-02');
  assert.deepEqual(rangeObject.sessionCodes, ['S-01', 'S-02']);

  const single = buildRoomSummary(room, 'S-01', { generatedAt: T3 });
  assert.equal(single.scope, 'single');
  assert.equal(single.label, 'S-01');
  assert.equal(single.title, 'Rangkuman Sesi S-01');
  assert.equal(single.kind, 'session_summary');
  assert.deepEqual(single.sessionCodes, ['S-01']);
  assert.equal(single.rowCount, 3);

  const singleObject = buildRoomSummary(room, { mode: 'single', code: 's-2' }, { generatedAt: T3 });
  assert.equal(singleObject.label, 'S-02');
  assert.equal(singleObject.title, 'Rangkuman Sesi S-02');
  assert.equal(singleObject.rowCount, 2);
});

test('buildRoomSummary meneruskan error selector dari session-engine', () => {
  const room = buildRoomWithSessions();

  throwsEngine(() => buildRoomSummary(room, 'S-03'), 'SESSION_NOT_CLOSED');
  throwsEngine(() => buildRoomSummary(room, 'S-99'), 'SESSION_NOT_FOUND');
  throwsEngine(() => buildRoomSummary(room, 'S-02..S-01'), 'INVALID_RANGE');
  throwsEngine(() => buildRoomSummary(room, 'S-05..S-09'), 'NO_SESSIONS_SELECTED');
  throwsEngine(() => buildRoomSummary(room, { mode: 'range', from: 'S-01' }), 'INVALID_RANGE');
  throwsEngine(() => buildRoomSummary(createRoom({ title: 'Kosong' }), 'all'), 'NO_SESSIONS_SELECTED');
});

// ---------------------------------------------------------------------------
// renderChartSvg — bar
// ---------------------------------------------------------------------------

test('renderChartSvg merender diagram bar dari ChartSpec hasil analyzer', () => {
  const snapshot = buildSessionSummary(makeSession('S-01', [entry(TASKS_CSV)]), { generatedAt: T1 });
  const spec = snapshot.charts.find(
    (chart) => chart.meta.kind === 'top_values' && chart.meta.column === 'tugas'
  );
  const svg = renderChartSvg(spec);

  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));
  assert.match(svg, /viewBox="0 0 360 200"/);
  assert.match(svg, /width="360" height="200"/);
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-label="Nilai tersering &quot;tugas&quot;"/);

  // Dua batang berwarna utama + label kategori & nilai.
  assert.equal((svg.match(/<rect[^>]*fill="#2563eb"/g) ?? []).length, 2);
  assert.ok(svg.includes('<title>Menulis: 2</title>'));
  assert.ok(svg.includes('<title>Review: 1</title>'));
  assert.ok(svg.includes('>Menulis</text>'));
  assert.ok(svg.includes('>Review</text>'));
  assert.ok(svg.includes('>2</text>'));
  assert.ok(svg.includes('>1</text>'));
  assert.ok(!svg.includes('Tidak ada data'));
});

test('renderChartSvg bar: tinggi batang proporsional, label panjang dipotong, ukuran kustom dihormati', () => {
  const spec = {
    type: 'bar',
    title: 'Uji',
    labels: ['A', 'B'],
    values: [10, 5],
  };
  const svg = renderChartSvg(spec);
  const heights = [...svg.matchAll(/<rect[^>]*fill="#2563eb"[^>]*>/g)].map((bar) =>
    Number(bar[0].match(/height="([\d.]+)"/)[1])
  );
  assert.equal(heights.length, 2);
  assert.ok(heights[0] > heights[1] && heights[1] > 0, 'batang bernilai lebih besar harus lebih tinggi');
  assert.ok(Math.abs(heights[0] / heights[1] - 2) < 0.01);

  const longLabel = 'Label yang sangat panjang sekali melebihi lebar slot diagram';
  const many = renderChartSvg({
    type: 'bar',
    title: 'Banyak',
    labels: [longLabel, 'B', 'C', 'D', 'E'],
    values: [1, 2, 3, 4, 5],
  });
  assert.ok(many.includes('Label yang…'), 'label sumbu dipotong agar muat');
  assert.ok(many.includes(`<title>${longLabel}: 1</title>`), 'label utuh tetap ada pada tooltip');

  const custom = renderChartSvg(spec, { width: 480, height: 240 });
  assert.match(custom, /viewBox="0 0 480 240"/);
  assert.match(custom, /width="480" height="240"/);

  const fallback = renderChartSvg(spec, { width: -10, height: 'lebar' });
  assert.match(fallback, /viewBox="0 0 360 200"/);
});

test('renderChartSvg bar tanpa data atau semua nilai nol menampilkan pesan kosong', () => {
  const noLabels = renderChartSvg({ type: 'bar', title: 'Kosong', labels: [], values: [] });
  assert.ok(noLabels.includes('Tidak ada data'));
  assert.equal((noLabels.match(/<rect[^>]*fill="#2563eb"/g) ?? []).length, 0);

  const zeros = renderChartSvg({ type: 'bar', labels: ['A', 'B'], values: [0, 0] });
  assert.ok(zeros.includes('Tidak ada data'));

  const negatives = renderChartSvg({ type: 'bar', labels: ['A'], values: [-3, 'x', Number.NaN] });
  assert.ok(negatives.includes('Tidak ada data'));
});

// ---------------------------------------------------------------------------
// renderChartSvg — donut
// ---------------------------------------------------------------------------

test('renderChartSvg merender donut kelengkapan dengan segmen, persentase, dan legenda', () => {
  const spec = {
    type: 'donut',
    title: 'Kelengkapan data',
    labels: ['Terisi', 'Kosong'],
    values: [7, 1],
    unit: 'sel',
    meta: { kind: 'completeness', percent: 88 },
  };
  const svg = renderChartSvg(spec);

  assert.match(svg, /viewBox="0 0 360 200"/);
  assert.match(svg, /aria-label="Kelengkapan data"/);
  assert.equal((svg.match(/<circle /g) ?? []).length, 2);
  assert.ok(svg.includes('stroke="#2563eb"'));
  assert.ok(svg.includes('stroke="#e2e8f0"'));
  assert.ok(svg.includes('>88%</text>'));
  assert.ok(svg.includes('>Terisi (7)</text>'));
  assert.ok(svg.includes('>Kosong (1)</text>'));
  assert.ok(svg.includes('<title>Terisi: 7</title>'));
  assert.ok(svg.includes('<title>Kosong: 1</title>'));

  const completed = renderChartSvg({
    type: 'donut',
    title: 'Kelengkapan data',
    labels: ['Terisi', 'Kosong'],
    values: [9, 0],
    meta: { percent: 100 },
  });
  assert.equal((completed.match(/<circle /g) ?? []).length, 1, 'segmen bernilai nol tidak digambar');
  assert.ok(completed.includes('>100%</text>'));
  assert.ok(completed.includes('>Kosong (0)</text>'));
});

test('renderChartSvg donut menghitung persentase sendiri bila meta tidak ada dan menangani total nol', () => {
  const svg = renderChartSvg({
    type: 'donut',
    title: 'Komposisi',
    labels: ['Ya', 'Tidak'],
    values: [1, 3],
  });
  assert.ok(svg.includes('>25%</text>'));
  assert.ok(svg.includes('>Ya (1)</text>'));
  assert.ok(svg.includes('>Tidak (3)</text>'));

  const empty = renderChartSvg({ type: 'donut', title: 'Kosong', labels: ['A', 'B'], values: [0, 0] });
  assert.ok(empty.includes('Tidak ada data'));
  assert.equal((empty.match(/<circle /g) ?? []).length, 0);
});

// ---------------------------------------------------------------------------
// renderChartSvg — keamanan & validasi
// ---------------------------------------------------------------------------

test('renderChartSvg meng-escape teks pengguna sehingga aman disisipkan sebagai SVG', () => {
  const svg = renderChartSvg({
    type: 'bar',
    title: '<script>alert("x")</script>',
    labels: ['A & <B>', "O'Neil"],
    values: [1, 2],
  });

  assert.ok(!svg.includes('<script>'));
  assert.ok(!svg.includes('<B>'));
  assert.ok(svg.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(svg.includes('A &amp; &lt;B&gt;'));
  assert.ok(svg.includes('<title>A &amp; &lt;B&gt;: 1</title>'));

  const donut = renderChartSvg({
    type: 'donut',
    title: '<b>Judul</b>',
    labels: ['<i>Ya</i>', 'A & B'],
    values: [1, 1],
  });
  assert.ok(!donut.includes('<i>'));
  assert.ok(donut.includes('&lt;b&gt;Judul&lt;/b&gt;'));
  assert.ok(donut.includes('&lt;i&gt;Ya&lt;/i&gt; (1)'));
});

test('renderChartSvg menolak spesifikasi diagram yang tidak valid', () => {
  throwsAnalyzer(() => renderChartSvg(null), 'INVALID_CHART');
  throwsAnalyzer(() => renderChartSvg({}), 'INVALID_CHART');
  throwsAnalyzer(() => renderChartSvg({ type: 'pie', labels: [], values: [] }), 'INVALID_CHART');
  throwsAnalyzer(() => renderChartSvg('bar'), 'INVALID_CHART');
});

test('AnalyzerError membawa name, code, dan pesan', () => {
  const error = new AnalyzerError('CONTOH', 'Pesan contoh.');
  assert.equal(error.name, 'AnalyzerError');
  assert.equal(error.code, 'CONTOH');
  assert.equal(error.message, 'Pesan contoh.');
  assert.ok(error instanceof Error);
});
