import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AppError,
  SAMPLE_DATA,
  TOPIC_OPTIONS,
  applyEntryAction,
  bootstrapState,
  buildChatMessage,
  buildRoomVizInState,
  closeActiveSessionInState,
  createRoomInState,
  deleteRoomInState,
  describeError,
  entryStatusOf,
  findEntry,
  findEntryReviewSnapshot,
  findMessage,
  formatClock,
  formatDateTime,
  ingestData,
  latestClosedSession,
  requireActiveRoom,
  reviewScopeInState,
  searchRoomData,
  selectRoomInState,
  startSessionInState,
} from '../src/app.js';
import { DataProcessorError } from '../src/data-processor.js';
import { SessionEngineError, getActiveSession, getSessionByCode } from '../src/session-engine.js';
import { AnalyzerError, renderChartSvg } from '../src/analyzer-viz.js';
import { StorageError, createInitialState, createStorage } from '../src/storage.js';

const T0 = '2026-01-01T08:00:00.000Z';
const T1 = '2026-01-01T09:00:00.000Z';
const T2 = '2026-01-01T10:00:00.000Z';
const T3 = '2026-01-01T11:00:00.000Z';

const TASKS_CSV = SAMPLE_DATA; // nama,tugas,jam + 4 baris (6 jam kerja)
const TASKS_CSV_2 = ['nama,tugas,jam', 'Eka,Review,1', 'Fajar,Menulis,9'].join('\n');
const DIRTY_CSV = ['nama,jam', 'Ani,2', ',x'].join('\n');

function stateWithRoom() {
  const { state } = createRoomInState(createInitialState(), {
    title: 'Daftar Tugas',
    topicType: 'tasks',
    createdAt: T0,
  });
  return state;
}

function throwsApp(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AppError, `error harus AppError, dapat: ${error}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    return true;
  });
}

function throwsNamed(fn, name, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.name, name);
    assert.equal(error.code, code);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Room
// ---------------------------------------------------------------------------

test('TOPIC_OPTIONS menyediakan pilihan topik umum', () => {
  assert.deepEqual(
    TOPIC_OPTIONS.map((option) => option.value),
    ['tasks', 'calories', 'completed_todo', 'custom']
  );
  assert.ok(TOPIC_OPTIONS.every((option) => typeof option.label === 'string' && option.label.length > 0));
});

test('createRoomInState, selectRoomInState, deleteRoomInState mengelola room aktif tanpa memutasi state lama', () => {
  const empty = createInitialState();
  const created = createRoomInState(empty, { title: '  Daftar Tugas  ', topicType: 'tasks', createdAt: T0 });
  assert.equal(created.room.title, 'Daftar Tugas');
  assert.equal(created.room.topicType, 'tasks');
  assert.equal(created.room.createdAt, T0);
  assert.equal(created.state.activeRoomId, created.room.id);
  assert.equal(created.state.rooms.length, 1);
  assert.equal(empty.rooms.length, 0, 'state lama tidak boleh berubah');

  const second = createRoomInState(created.state, { title: 'Kalori', topicType: 'calories', createdAt: T1 });
  assert.equal(second.state.rooms.length, 2);
  assert.equal(second.state.activeRoomId, second.room.id);
  assert.equal(second.room.topicType, 'calories');

  const selected = selectRoomInState(second.state, created.room.id);
  assert.equal(selected.activeRoomId, created.room.id);
  assert.equal(second.state.activeRoomId, second.room.id);

  const deletedActive = deleteRoomInState(selected, created.room.id);
  assert.deepEqual(
    deletedActive.rooms.map((room) => room.id),
    [second.room.id]
  );
  assert.equal(deletedActive.activeRoomId, second.room.id, 'room tersisa menjadi aktif');

  const deletedLast = deleteRoomInState(deletedActive, second.room.id);
  assert.deepEqual(deletedLast, { version: 1, rooms: [], activeRoomId: null });

  const withCustom = createRoomInState(empty, { title: 'Catatan', createdAt: T1 });
  assert.equal(withCustom.room.topicType, 'custom');

  throwsNamed(() => createRoomInState(empty, { title: '   ' }), 'SessionEngineError', 'INVALID_TITLE');
  throwsNamed(() => createRoomInState(empty, { title: 'X', topicType: '' }), 'SessionEngineError', 'INVALID_TOPIC_TYPE');

  throwsApp(() => selectRoomInState(created.state, 'tidak-ada'), 'ROOM_NOT_FOUND');
  throwsApp(() => deleteRoomInState(created.state, 'tidak-ada'), 'ROOM_NOT_FOUND');
  assert.throws(() => requireActiveRoom(empty), (error) => error instanceof AppError && error.code === 'NO_ROOM');
});

// ---------------------------------------------------------------------------
// Sesi
// ---------------------------------------------------------------------------

test('startSessionInState memulai sesi berkode dan menambah pesan sistem', () => {
  throwsApp(() => startSessionInState(createInitialState(), { at: T0 }), 'NO_ROOM');

  const state = stateWithRoom();
  const started = startSessionInState(state, { at: T0 });
  assert.equal(started.session.code, 'S-01');
  assert.equal(started.session.status, 'active');
  assert.equal(started.message.kind, 'text');
  assert.equal(started.message.sender, 'system');
  assert.match(started.message.content, /Sesi S-01 dimulai/);
  assert.deepEqual(started.message.payload, {
    event: 'session_started',
    sessionId: started.session.sessionId,
    sessionCode: 'S-01',
  });
  assert.deepEqual(started.room.messages, [started.message]);
  assert.equal(getActiveSession(started.state.rooms[0]).code, 'S-01');
  assert.equal(state.rooms[0].sessions.length, 0, 'state lama tidak berubah');

  throwsNamed(() => startSessionInState(started.state, { at: T1 }), 'SessionEngineError', 'SESSION_ACTIVE');
});

// ---------------------------------------------------------------------------
// Input data — data bersih
// ---------------------------------------------------------------------------

test('ingestData data bersih tanpa sesi aktif: otomatis mulai sesi, catat entri asli, lalu review + diagram', () => {
  const state = stateWithRoom();
  const before = JSON.stringify(state);

  const result = ingestData(state, { text: TASKS_CSV, at: T1 });

  assert.equal(JSON.stringify(state), before, 'state lama tidak boleh dimutasi');
  assert.equal(result.autoStarted, true);
  assert.equal(result.session.code, 'S-01');
  assert.equal(result.session.status, 'active');
  assert.equal(result.room.sessions.length, 1, 'hanya satu sesi dibuat');
  assert.equal(result.parsed.format, 'csv');
  assert.deepEqual(
    result.messages.map((message) => `${message.sender}:${message.kind}`),
    ['system:text', 'user:text', 'system:review']
  );
  assert.deepEqual(result.room.messages, result.messages);
  assert.deepEqual(result.state.rooms[0], result.room);

  const [startedMessage, dataMessage, reviewMessage] = result.messages;
  assert.equal(startedMessage.payload.event, 'session_started');
  assert.equal(dataMessage.sessionCode, 'S-01');
  assert.equal(
    dataMessage.content,
    'Data teks diterima (format CSV): 4 baris, 3 kolom, tanpa masalah data.'
  );
  assert.equal(dataMessage.payload.entryId, result.entry.id);
  assert.equal(dataMessage.payload.source, 'text');
  assert.equal(dataMessage.payload.rowCount, 4);
  assert.equal(dataMessage.payload.columnCount, 3);
  assert.equal(dataMessage.payload.issueCount, 0);
  assert.deepEqual(dataMessage.payload.columns, ['nama', 'tugas', 'jam']);
  assert.deepEqual(dataMessage.payload.previewRows[0], { nama: 'Ani', tugas: 'Menulis', jam: '2' });
  assert.equal(dataMessage.payload.previewRows.length, 4);

  // Entri sesi menyimpan data asli apa adanya.
  assert.equal(result.entry.status, 'processed');
  assert.equal(result.entry.processMode, 'all');
  assert.equal(result.entry.rawText, TASKS_CSV);
  assert.equal(result.entry.parsed.rows.length, 4);
  assert.equal(result.entry.processingMessageId, reviewMessage.id);
  assert.equal(result.entry.issueMessageId, null);
  assert.equal(result.room.sessions[0].entries.length, 1);
  assert.equal(result.room.sessions[0].entries[0].rawText, TASKS_CSV);

  // Review: snapshot entry_review dengan diagram & interpretasi.
  const snapshot = reviewMessage.payload;
  assert.equal(reviewMessage.sender, 'system');
  assert.equal(reviewMessage.kind, 'review');
  assert.equal(reviewMessage.sessionCode, 'S-01');
  assert.match(reviewMessage.content, /^Review data: Data berisi 4 baris dan 3 kolom\./);
  assert.equal(snapshot.kind, 'entry_review');
  assert.equal(snapshot.scope, 'entry');
  assert.equal(snapshot.title, 'Review Data — S-01');
  assert.equal(snapshot.entryId, result.entry.id);
  assert.equal(snapshot.mode, 'all');
  assert.equal(snapshot.processedRowCount, 4);
  assert.equal(snapshot.originalRowCount, 4);
  assert.equal(snapshot.originalIssueCount, 0);
  assert.equal(snapshot.rowCount, 4);
  assert.equal(snapshot.columnCount, 3);
  assert.equal(snapshot.review.completeness, 1);
  assert.equal(snapshot.charts.length, 4);
  const jam = snapshot.review.columns.find((column) => column.name === 'jam');
  assert.equal(jam.sum, 14);
  assert.equal(jam.mean, 3.5);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'snapshot harus aman untuk localStorage');

  // Renderer diagram dapat langsung memakai spesifikasi dari snapshot.
  const svg = renderChartSvg(snapshot.charts[0]);
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('>100%</text>'));
});

test('ingestData memakai sesi aktif yang sudah ada dan tidak membuat sesi/pesan mulai baru', () => {
  let state = stateWithRoom();
  state = startSessionInState(state, { at: T0 }).state;
  const result = ingestData(state, { text: TASKS_CSV, at: T1 });

  assert.equal(result.autoStarted, false);
  assert.equal(result.session.code, 'S-01');
  assert.deepEqual(
    result.messages.map((message) => message.kind),
    ['text', 'review']
  );
  assert.equal(result.room.sessions.length, 1, 'tidak membuat S-02');
  assert.equal(result.room.sessions[0].entries.length, 1);

  const second = ingestData(result.state, { text: TASKS_CSV_2, at: T2 });
  assert.equal(second.autoStarted, false);
  assert.equal(second.session.code, 'S-01');
  assert.equal(second.room.sessions.length, 1);
  assert.equal(second.room.sessions[0].entries.length, 2);
  assert.deepEqual(
    second.room.messages.map((message) => message.kind),
    ['text', 'text', 'review', 'text', 'review']
  );
  const secondReview = second.room.messages.at(-1);
  assert.equal(secondReview.payload.rowCount, 2, 'review per entri hanya menghitung entri terbaru');
  assert.equal(secondReview.payload.processedRowCount, 2);
});

test('ingestData file memakai kind "file", nama file, dan tetap mendukung JSON', () => {
  const state = stateWithRoom();
  const fileResult = ingestData(state, {
    text: TASKS_CSV,
    fileName: 'tugas.csv',
    source: 'file',
    at: T1,
  });

  assert.equal(fileResult.dataMessage.kind, 'file');
  assert.equal(fileResult.dataMessage.sender, 'user');
  assert.equal(
    fileResult.dataMessage.content,
    'File "tugas.csv" diterima (format CSV): 4 baris, 3 kolom, tanpa masalah data.'
  );
  assert.equal(fileResult.entry.source, 'file');
  assert.equal(fileResult.entry.fileName, 'tugas.csv');
  assert.equal(fileResult.reviewMessage.kind, 'review');
  assert.match(fileResult.reviewMessage.content, /^Review data "tugas\.csv": /);
  assert.equal(fileResult.reviewMessage.payload.sourceLabel, 'tugas.csv');

  const jsonResult = ingestData(fileResult.state, {
    text: '[{"produk":"Kopi","harga":15000},{"produk":"Teh","harga":8000},{"produk":"Kopi","harga":12000}]',
    fileName: 'produk.json',
    source: 'file',
    at: T2,
  });
  assert.equal(jsonResult.parsed.format, 'json');
  assert.equal(jsonResult.parsed.columns.length, 2);
  assert.equal(jsonResult.reviewMessage.payload.rowCount, 3);
  const harga = jsonResult.reviewMessage.payload.review.columns.find((column) => column.name === 'harga');
  assert.equal(harga.type, 'number');
  assert.equal(harga.sum, 35000);
  assert.equal(harga.mean, 35000 / 3);
});

// ---------------------------------------------------------------------------
// Input data — validasi error
// ---------------------------------------------------------------------------

test('ingestData menolak input tidak valid tanpa mengubah state atau membuat sesi', () => {
  throwsApp(() => ingestData(createInitialState(), { text: TASKS_CSV, at: T0 }), 'NO_ROOM');

  const state = stateWithRoom();
  const before = JSON.stringify(state);

  throwsNamed(() => ingestData(state, { text: '   \n  ', at: T1 }), 'DataProcessorError', 'EMPTY_INPUT');
  throwsNamed(() => ingestData(state, { text: 123, at: T1 }), 'DataProcessorError', 'INVALID_INPUT');
  throwsNamed(() => ingestData(state, { text: TASKS_CSV, format: 'xml', at: T1 }), 'DataProcessorError', 'INVALID_OPTION');

  assert.equal(JSON.stringify(state), before, 'state harus utuh setelah input gagal');
  assert.equal(state.rooms[0].sessions.length, 0);
  assert.equal(state.rooms[0].messages.length, 0);
});

// ---------------------------------------------------------------------------
// "Beritahu dulu" — data bermasalah
// ---------------------------------------------------------------------------

test('ingestData data bermasalah mengirim issue_report + opsi dan TIDAK memproses otomatis', () => {
  const state = stateWithRoom();
  const result = ingestData(state, { text: DIRTY_CSV, at: T1 });

  assert.equal(result.autoStarted, true);
  assert.deepEqual(
    result.messages.map((message) => message.kind),
    ['text', 'text', 'issue_report']
  );
  assert.equal(result.reviewMessage, null);
  assert.equal(result.reportMessage.sender, 'system');
  assert.match(result.reportMessage.content, /^Laporan masalah data: 2 masalah ditemukan\. Data asli tidak diubah atau dihapus\./);
  assert.match(result.reportMessage.content, /Tinjau laporan ini sebelum memproses atau mengunduh data\./);
  assert.equal(result.dataMessage.payload.issueCount, 2);
  assert.equal(result.dataMessage.content, 'Data teks diterima (format CSV): 2 baris, 2 kolom, 2 masalah data ditemukan.');

  const reportPayload = result.reportMessage.payload;
  assert.equal(reportPayload.entryId, result.entry.id);
  assert.equal(reportPayload.resolved, false);
  assert.equal(reportPayload.action, null);
  assert.equal(reportPayload.summary.total, 2);
  assert.equal(reportPayload.summary.byType.empty_field, 1);
  assert.equal(reportPayload.summary.byType.invalid_number, 1);
  assert.deepEqual(reportPayload.summary.affectedRows, [1]);
  assert.equal(reportPayload.issues.length, 2);
  assert.deepEqual(
    reportPayload.options.map((option) => option.id),
    ['review_issues', 'process_valid_only', 'cancel']
  );
  assert.match(reportPayload.options[1].label, /1 baris yang valid/);

  assert.equal(result.entry.status, 'pending');
  assert.equal(result.entry.processMode, null);
  assert.equal(result.entry.issueMessageId, result.reportMessage.id);
  assert.equal(result.entry.processingMessageId, null);
  assert.equal(result.entry.parsed.rows.length, 2);
  assert.deepEqual(result.entry.parsed.rows[1].values, { nama: '', jam: 'x' }, 'data asli tidak dibersihkan');
  assert.equal(result.room.messages.at(-1).kind, 'issue_report');
  assert.equal(findEntryReviewSnapshot(result.room, result.entry.id), null);
  assert.equal(entryStatusOf(result.room, result.entry.id), 'pending');
});

test('applyEntryAction "process_valid_only" memproses baris valid saja, menandai laporan selesai, dan menjaga data asli', () => {
  const state = stateWithRoom();
  const ingested = ingestData(state, { text: DIRTY_CSV, at: T1 });
  const entryId = ingested.entry.id;
  const before = JSON.stringify(ingested.state);

  throwsApp(() => applyEntryAction(ingested.state, { entryId, action: 'review_issues', at: T2 }), 'INVALID_ACTION');
  throwsApp(() => applyEntryAction(ingested.state, { entryId, action: 'process', at: T2 }), 'INVALID_ACTION');
  throwsApp(() => applyEntryAction(ingested.state, { entryId, action: 'hapus', at: T2 }), 'INVALID_ACTION');
  throwsApp(() => applyEntryAction(ingested.state, { entryId: 'entry-tidak-ada', action: 'cancel', at: T2 }), 'ENTRY_NOT_FOUND');
  assert.equal(JSON.stringify(ingested.state), before, 'aksi tidak valid tidak boleh mengubah state');

  const acted = applyEntryAction(ingested.state, { entryId, action: 'process_valid_only', at: T2 });

  assert.equal(JSON.stringify(ingested.state), before, 'state lama tetap utuh');
  assert.equal(acted.entry.status, 'processed');
  assert.equal(acted.entry.processMode, 'valid_only');
  assert.equal(acted.entry.processingMessageId, acted.reviewMessage.id);

  const report = acted.room.messages.find((message) => message.kind === 'issue_report');
  assert.equal(report.payload.resolved, true);
  assert.equal(report.payload.action, 'process_valid_only');
  assert.equal(report.payload.resolvedAt, T2);
  assert.equal(report.payload.options.length, 3, 'opsi asli tetap tersimpan untuk riwayat');

  const review = acted.reviewMessage;
  assert.ok(review);
  assert.equal(acted.room.messages.at(-1), review);
  assert.equal(review.kind, 'review');
  assert.equal(review.sender, 'system');
  assert.equal(review.sessionCode, 'S-01');
  assert.match(
    review.content,
    /^Review data \(hanya 1 dari 2 baris valid diproses; data asli tidak diubah\): /
  );
  assert.equal(review.payload.kind, 'entry_review');
  assert.equal(review.payload.mode, 'valid_only');
  assert.equal(review.payload.title, 'Review Data Baris Valid — S-01');
  assert.equal(review.payload.entryId, entryId);
  assert.equal(review.payload.processedRowCount, 1);
  assert.equal(review.payload.originalRowCount, 2);
  assert.equal(review.payload.originalIssueCount, 2);
  assert.equal(review.payload.review.rowCount, 1);
  assert.equal(review.payload.review.completeness, 1);
  assert.ok(review.payload.charts.length >= 1);
  assert.equal(review.payload.charts[0].type, 'donut');
  assert.deepEqual(review.payload.charts[0].values, [2, 0]);

  // Data asli di entri tetap 2 baris dengan 2 masalah.
  const stored = findEntry(acted.room, entryId).entry;
  assert.equal(stored.parsed.rows.length, 2);
  assert.equal(stored.parsed.issues.length, 2);
  assert.deepEqual(stored.parsed.rows[1].values, { nama: '', jam: 'x' });

  // Review snapshot dapat ditemukan kembali dari room.
  assert.deepEqual(findEntryReviewSnapshot(acted.room, entryId), review.payload);
  assert.equal(entryStatusOf(acted.room, entryId), 'processed');

  // Tidak bisa ditindaklanjuti dua kali.
  throwsApp(
    () => applyEntryAction(acted.state, { entryId, action: 'process_valid_only', at: T3 }),
    'INVALID_ACTION'
  );
  throwsApp(() => applyEntryAction(acted.state, { entryId, action: 'cancel', at: T3 }), 'INVALID_ACTION');
});

test('applyEntryAction "cancel" membatalkan pemrosesan tanpa menghapus data dan memberi kabar sistem', () => {
  const state = stateWithRoom();
  const ingested = ingestData(state, { text: DIRTY_CSV, at: T1 });
  const entryId = ingested.entry.id;

  const acted = applyEntryAction(ingested.state, { entryId, action: 'cancel', at: T2 });

  assert.equal(acted.reviewMessage, null);
  assert.equal(acted.snapshot, undefined);
  assert.equal(acted.entry.status, 'canceled');
  assert.equal(acted.entry.processMode, null);
  assert.equal(acted.entry.processingMessageId, null);
  assert.deepEqual(
    acted.room.messages.map((message) => message.kind),
    ['text', 'text', 'issue_report', 'text']
  );

  const notice = acted.room.messages.at(-1);
  assert.equal(notice, acted.noticeMessage);
  assert.equal(notice.sender, 'system');
  assert.equal(notice.kind, 'text');
  assert.match(notice.content, /^Pemrosesan data dibatalkan\. Data asli tetap tersimpan di sesi S-01 dan tidak diubah\./);
  assert.deepEqual(notice.payload, { event: 'processing_canceled', entryId });

  const report = acted.room.messages.find((message) => message.kind === 'issue_report');
  assert.equal(report.payload.resolved, true);
  assert.equal(report.payload.action, 'cancel');
  assert.equal(report.payload.resolvedAt, T2);

  const stored = findEntry(acted.room, entryId).entry;
  assert.equal(stored.parsed.rows.length, 2, 'data asli tetap ada');
  assert.equal(stored.parsed.issues.length, 2);
  assert.equal(entryStatusOf(acted.room, entryId), 'canceled');
  assert.equal(findEntryReviewSnapshot(acted.room, entryId), null);

  throwsApp(() => applyEntryAction(acted.state, { entryId, action: 'cancel', at: T3 }), 'INVALID_ACTION');
});

// ---------------------------------------------------------------------------
// Akhiri sesi, rangkuman lintas sesi, review
// ---------------------------------------------------------------------------

function buildTwoClosedSessions() {
  let state = stateWithRoom();
  state = ingestData(state, { text: TASKS_CSV, at: T0 }).state;
  state = closeActiveSessionInState(state, { at: T1 }).state;

  state = startSessionInState(state, { at: T1 }).state;
  state = ingestData(state, { text: TASKS_CSV_2, at: T1 }).state;
  state = closeActiveSessionInState(state, { at: T2 }).state;

  state = startSessionInState(state, { at: T2 }).state;
  state = ingestData(state, { text: DIRTY_CSV, at: T2 }).state;
  return state; // S-01 & S-02 tertutup, S-03 aktif
}

test('closeActiveSessionInState mengakhiri sesi, menyimpan snapshot, dan mengirim summary_viz ke chat', () => {
  throwsApp(() => closeActiveSessionInState(createInitialState(), { at: T1 }), 'NO_ROOM');
  throwsApp(() => closeActiveSessionInState(stateWithRoom(), { at: T1 }), 'NO_ACTIVE_SESSION');

  const ingested = ingestData(stateWithRoom(), { text: TASKS_CSV, at: T1 });
  const before = JSON.stringify(ingested.state);

  const closed = closeActiveSessionInState(ingested.state, { at: T2 });

  assert.equal(JSON.stringify(ingested.state), before, 'state lama tetap utuh');
  assert.equal(closed.session.status, 'closed');
  assert.equal(closed.session.endedAt, T2);
  assert.equal(closed.snapshot.kind, 'session_summary');
  assert.equal(closed.snapshot.scope, 'session');
  assert.equal(closed.snapshot.title, 'Rangkuman Sesi S-01');
  assert.equal(closed.snapshot.generatedAt, T2);
  assert.equal(closed.snapshot.rowCount, 4);
  assert.equal(closed.snapshot.charts.length, 4);
  assert.deepEqual(closed.session.summarySnapshot, closed.snapshot);
  assert.equal(getActiveSession(closed.room), null);

  const message = closed.message;
  assert.equal(closed.room.messages.at(-1), message);
  assert.equal(message.kind, 'summary_viz');
  assert.equal(message.sender, 'system');
  assert.equal(message.sessionId, closed.session.sessionId);
  assert.equal(message.sessionCode, 'S-01');
  assert.match(message.content, /^Sesi S-01 diakhiri\. Data berisi 4 baris dan 3 kolom\./);
  assert.equal(message.payload.trigger, 'session_close');
  assert.equal(message.payload.kind, 'session_summary');
  assert.equal(message.payload.sessionCodes[0], 'S-01');
  assert.equal(message.payload.review.rowCount, 4);
  assert.deepEqual(message.payload.charts, closed.snapshot.charts);
  assert.equal(message.payload.generatedAt, T2);

  throwsApp(() => closeActiveSessionInState(closed.state, { at: T3 }), 'NO_ACTIVE_SESSION');

  // Sesi berikutnya memakai kode baru.
  const restarted = startSessionInState(closed.state, { at: T3 });
  assert.equal(restarted.session.code, 'S-02');
  assert.deepEqual(
    restarted.room.messages.slice(-2).map((item) => item.kind),
    ['summary_viz', 'text']
  );
});

test('closeActiveSessionInState pada sesi kosong tetap membuat snapshot aman', () => {
  let state = stateWithRoom();
  state = startSessionInState(state, { at: T0 }).state;
  const closed = closeActiveSessionInState(state, { at: T1 });

  assert.equal(closed.snapshot.rowCount, 0);
  assert.equal(closed.snapshot.entryCount, 0);
  assert.deepEqual(closed.snapshot.charts, []);
  assert.match(closed.snapshot.review.interpretation, /Belum ada baris data yang dapat dianalisis\./);
  assert.equal(closed.message.kind, 'summary_viz');
  assert.match(closed.message.content, /^Sesi S-01 diakhiri\. Belum ada baris data/);
});

test('buildRoomVizInState merangkum semua sesi, rentang, dan satu sesi tertutup', () => {
  const state = buildTwoClosedSessions();
  const before = JSON.stringify(state);

  const all = buildRoomVizInState(state, { selector: 'all', at: T3 });
  assert.equal(JSON.stringify(state), before, 'state lama tetap utuh');
  assert.equal(all.snapshot.kind, 'multi_session_summary');
  assert.equal(all.snapshot.scope, 'all');
  assert.equal(all.snapshot.title, 'Rangkuman Semua Sesi');
  assert.deepEqual(all.snapshot.sessionCodes, ['S-01', 'S-02'], 'S-03 aktif tidak ikut');
  assert.equal(all.snapshot.rowCount, 6);
  assert.equal(all.message.kind, 'summary_viz');
  assert.equal(all.message.sender, 'system');
  assert.equal(all.message.sessionId, null);
  assert.equal(all.message.sessionCode, null);
  assert.equal(all.message.payload.trigger, 'room_viz');
  assert.match(all.message.content, /^Rangkuman Semua Sesi: Data berisi 6 baris dan 3 kolom\./);
  const { trigger, ...payloadSnapshot } = all.message.payload;
  assert.equal(trigger, 'room_viz');
  assert.deepEqual(payloadSnapshot, all.snapshot);
  assert.equal(all.state.rooms[0].messages.at(-1), all.message);

  const range = buildRoomVizInState(state, { selector: 'S-01..S-02', at: T3 });
  assert.equal(range.snapshot.scope, 'range');
  assert.equal(range.snapshot.label, 'S-01..S-02');
  assert.equal(range.snapshot.title, 'Rangkuman Rentang Sesi S-01..S-02');
  assert.deepEqual(range.snapshot.sessionCodes, ['S-01', 'S-02']);
  assert.equal(range.message.sessionId, null);
  assert.match(range.message.content, /^Rangkuman Rentang Sesi S-01\.\.S-02: /);

  const rangeObject = buildRoomVizInState(state, {
    selector: { mode: 'range', from: 'S-01', to: 'S-02' },
    at: T3,
  });
  assert.equal(rangeObject.snapshot.label, 'S-01..S-02');
  assert.equal(rangeObject.snapshot.rowCount, 6);

  const single = buildRoomVizInState(state, { selector: 'S-02', at: T3 });
  const s2 = getSessionByCode(state.rooms[0], 'S-02');
  assert.equal(single.snapshot.scope, 'single');
  assert.equal(single.snapshot.kind, 'session_summary');
  assert.equal(single.snapshot.label, 'S-02');
  assert.equal(single.snapshot.rowCount, 2);
  assert.equal(single.message.sessionCode, 'S-02');
  assert.equal(single.message.sessionId, s2.sessionId);
  assert.match(single.message.content, /^Rangkuman Sesi S-02: /);

  // Error dari session-engine diteruskan dan state tidak berubah.
  throwsNamed(() => buildRoomVizInState(state, { selector: 'S-03' }), 'SessionEngineError', 'SESSION_NOT_CLOSED');
  throwsNamed(() => buildRoomVizInState(state, { selector: 'S-02..S-01' }), 'SessionEngineError', 'INVALID_RANGE');
  throwsNamed(() => buildRoomVizInState(state, { selector: 'S-08..S-09' }), 'SessionEngineError', 'NO_SESSIONS_SELECTED');
  throwsNamed(
    () => buildRoomVizInState(stateWithRoom(), { selector: 'all' }),
    'SessionEngineError',
    'NO_SESSIONS_SELECTED'
  );
  assert.equal(JSON.stringify(state), before);
});

test('reviewScopeInState: sesi aktif, sesi tertutup terakhir, selector, dan error tanpa sesi', () => {
  throwsApp(
    () => reviewScopeInState(stateWithRoom(), { at: T0 }),
    'NO_SESSIONS'
  );

  // Sesi aktif berisi data → review sesi aktif (tanpa menutup sesi).
  const activeState = ingestData(stateWithRoom(), { text: TASKS_CSV, at: T1 }).state;
  const activeReview = reviewScopeInState(activeState, { at: T2 });

  assert.equal(activeReview.snapshot.kind, 'session_summary');
  assert.equal(activeReview.snapshot.scope, 'session');
  assert.equal(activeReview.snapshot.label, 'S-01');
  assert.equal(activeReview.snapshot.rowCount, 4);
  assert.equal(activeReview.message.kind, 'review');
  assert.equal(activeReview.message.sender, 'system');
  assert.equal(activeReview.message.sessionCode, 'S-01');
  assert.equal(activeReview.message.payload.trigger, 'session_review');
  assert.equal(activeReview.message.payload.kind, 'session_summary');
  assert.match(activeReview.message.content, /^Review & interpretasi Sesi S-01: Data berisi 4 baris dan 3 kolom\./);
  assert.equal(activeReview.room.sessions[0].status, 'active', 'review tidak menutup sesi');
  assert.equal(activeReview.state.rooms[0].messages.at(-1), activeReview.message);

  // Tanpa sesi aktif → sesi tertutup terakhir (S-02).
  let closedState = closeActiveSessionInState(activeState, { at: T2 }).state;
  closedState = startSessionInState(closedState, { at: T2 }).state;
  closedState = ingestData(closedState, { text: TASKS_CSV_2, at: T2 }).state;
  closedState = closeActiveSessionInState(closedState, { at: T3 }).state;

  const latest = reviewScopeInState(closedState, { at: T3 });
  assert.equal(latest.snapshot.label, 'S-02');
  assert.equal(latest.message.sessionCode, 'S-02');
  assert.equal(latest.message.payload.trigger, 'session_review');
  assert.match(latest.message.content, /^Review & interpretasi Sesi S-02: Data berisi 2 baris dan 3 kolom\./);
  assert.equal(latest.snapshot.rowCount, 2);
  assert.equal(latest.room.sessions.filter((session) => session.status === 'active').length, 0);

  // Selector tertentu → aturan buildRoomSummary (hanya sesi tertutup).
  const selected = reviewScopeInState(closedState, { selector: 'S-01', at: T3 });
  assert.equal(selected.snapshot.label, 'S-01');
  assert.equal(selected.message.sessionCode, 'S-01');
  assert.equal(selected.message.payload.trigger, 'room_review');
  assert.match(selected.message.content, /^Review & interpretasi Sesi S-01: /);

  const all = reviewScopeInState(closedState, { selector: 'all', at: T3 });
  assert.equal(all.snapshot.title, 'Rangkuman Semua Sesi');
  assert.equal(all.snapshot.rowCount, 6);
  assert.equal(all.message.sessionCode, null);
  assert.equal(all.message.payload.trigger, 'room_review');
  assert.match(all.message.content, /^Review & interpretasi Rangkuman Semua Sesi: /);

  throwsNamed(
    () => reviewScopeInState(stateWithRoom(), { selector: 'all' }),
    'SessionEngineError',
    'NO_SESSIONS_SELECTED'
  );
});

test('latestClosedSession memilih sesi tertutup terakhir; findEntry, findMessage, buildChatMessage bekerja', () => {
  const state = buildTwoClosedSessions();
  const room = state.rooms[0];

  assert.equal(latestClosedSession(room).code, 'S-02');
  assert.equal(latestClosedSession(stateWithRoom()), null);

  const s1Session = getSessionByCode(room, 'S-01');
  const entryId = s1Session.entries[0].id;
  const found = findEntry(room, entryId);
  assert.equal(found.session.code, 'S-01');
  assert.equal(found.entry.id, entryId);
  assert.equal(findEntry(room, 'tidak-ada'), null);
  assert.equal(entryStatusOf(room, 'tidak-ada'), 'unknown');

  const message = room.messages[0];
  assert.equal(findMessage(room, message.id), message);
  assert.equal(findMessage(room, 'tidak-ada'), null);

  const custom = buildChatMessage({
    roomId: 'r1',
    session: { sessionId: 'ses-1', code: 'S-09' },
    sender: 'user',
    kind: 'text',
    content: 'Halo',
    payload: { a: 1 },
    createdAt: T0,
  });
  assert.equal(custom.roomId, 'r1');
  assert.equal(custom.sessionId, 'ses-1');
  assert.equal(custom.sessionCode, 'S-09');
  assert.equal(custom.payload.a, 1);
  assert.ok(custom.id.length > 0);

  const bare = buildChatMessage({ roomId: 'r1', kind: 'text', content: 'x', createdAt: T0 });
  assert.equal(bare.sessionId, null);
  assert.equal(bare.sessionCode, null);
  assert.equal(bare.payload, null);
});

// ---------------------------------------------------------------------------
// Pencarian data di room
// ---------------------------------------------------------------------------

test('searchRoomData mencari baris di semua sesi/entri room termasuk sesi aktif dan entri yang dibatalkan', () => {
  const state = buildTwoClosedSessions();
  const room = state.rooms[0];

  const menulis = searchRoomData(room, 'menulis');
  assert.equal(menulis.length, 3, '2 baris dari S-01 + 1 baris dari S-02');
  assert.deepEqual(
    menulis.map((result) => [result.sessionCode, result.row.values.nama]),
    [
      ['S-01', 'Ani'],
      ['S-01', 'Citra'],
      ['S-02', 'Fajar'],
    ]
  );
  assert.deepEqual(menulis[0].matchedFields, ['tugas']);
  assert.equal(menulis[0].roomId, room.id);
  assert.equal(menulis[0].sessionId, getSessionByCode(room, 'S-01').sessionId);
  assert.equal(typeof menulis[0].entryId, 'string');
  assert.equal(menulis[0].source, 'text');
  assert.equal(menulis[0].fileName, null);
  assert.equal(menulis[0].rowIndex, 0);

  const dina = searchRoomData(room, 'DINA');
  assert.equal(dina.length, 1);
  assert.equal(dina[0].sessionCode, 'S-01');
  assert.deepEqual(dina[0].row.values, { nama: 'Dina', tugas: 'Review', jam: '5' });

  assert.equal(searchRoomData(room, 'dina', { caseSensitive: true }).length, 0);
  assert.equal(searchRoomData(room, 'Dina', { caseSensitive: true }).length, 1);

  // Entri bermasalah di sesi aktif tetap dapat dicari; data asli tidak diubah.
  const dirty = searchRoomData(room, 'x');
  assert.equal(dirty.length, 1);
  assert.equal(dirty[0].sessionCode, 'S-03');
  assert.deepEqual(dirty[0].row.values, { nama: '', jam: 'x' });

  assert.deepEqual(searchRoomData(room, '   '), []);
  assert.deepEqual(searchRoomData(room, 'tidak-ada-di-data'), []);
  assert.deepEqual(searchRoomData(stateWithRoom().rooms[0], 'apa pun'), []);

  throwsNamed(() => searchRoomData(room, 42), 'DataProcessorError', 'INVALID_QUERY');
  throwsApp(() => searchRoomData(null, 'x'), 'NO_ROOM');
  throwsApp(() => searchRoomData({ sessions: 'rusak' }, 'x'), 'NO_ROOM');
});

// ---------------------------------------------------------------------------
// Bootstrap & helper format
// ---------------------------------------------------------------------------

function createMemoryBackend(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    dump: () => Object.fromEntries(store),
  };
}

test('bootstrapState menyemai room contoh saat penyimpanan kosong dan memuatnya kembali tanpa duplikasi', () => {
  const backend = createMemoryBackend();
  const storage = createStorage({ backend });
  const now = T1;

  const first = bootstrapState(storage, { now });
  assert.equal(first.loaded.status, 'empty');
  assert.equal(first.seededRoom.title, 'Daftar Tugas');
  assert.equal(first.seededRoom.topicType, 'tasks');
  assert.equal(first.state.rooms.length, 1);
  assert.equal(first.state.activeRoomId, first.seededRoom.id);
  assert.equal(Object.keys(backend.dump()).length, 1);

  const second = bootstrapState(storage, { now: T2 });
  assert.equal(second.loaded.status, 'ok');
  assert.equal(second.seededRoom, null);
  assert.equal(second.state.rooms.length, 1);
  assert.equal(second.state.rooms[0].id, first.seededRoom.id);
});

test('bootstrapState memulihkan state korup menjadi state kosong lalu menyemai room contoh', () => {
  const backend = createMemoryBackend({ 'data-sandbox-chat:v1': '{rusak' });
  const storage = createStorage({ backend });

  const boot = bootstrapState(storage, { now: T1 });
  assert.equal(boot.loaded.status, 'corrupt');
  assert.equal(boot.loaded.warnings.length, 1);
  assert.equal(boot.state.rooms.length, 1);
  assert.equal(boot.state.rooms[0].title, 'Daftar Tugas');
  assert.equal(storage.load().status, 'ok', 'state yang sudah disemai tersimpan sehat');
});

test('bootstrapState tetap berjalan saat localStorage tidak tersedia (fallback memori)', () => {
  const storage = createStorage({ backend: null });
  const boot = bootstrapState(storage, { now: T1 });
  assert.equal(boot.loaded.status, 'unavailable');
  assert.equal(boot.state.rooms.length, 1);
  assert.equal(boot.state.activeRoomId, boot.seededRoom.id);
});

test('formatDateTime, formatClock, describeError, dan SAMPLE_DATA', () => {
  assert.match(formatDateTime(T1), /2026/);
  assert.notEqual(formatDateTime(T1), '-');
  assert.equal(formatDateTime('bukan-tanggal'), '-');
  assert.equal(formatDateTime(null), '-');
  assert.equal(formatClock('bukan-tanggal'), '-');
  assert.equal(formatClock(null), '-');
  assert.match(formatClock(T1), /\d{2}[.:]\d{2}/);

  const dataError = new DataProcessorError('EMPTY_INPUT', 'Tidak ada data.');
  assert.equal(describeError(dataError), 'Tidak ada data.');
  assert.equal(
    describeError(new SessionEngineError('SESSION_ACTIVE', 'Sesi masih aktif.')),
    'Sesi masih aktif.'
  );
  assert.equal(describeError(new AnalyzerError('INVALID_CHART', 'Diagram salah.')), 'Diagram salah.');
  assert.equal(describeError(new StorageError('INVALID_EXPORT', 'Ekspor gagal.')), 'Ekspor gagal.');
  assert.equal(describeError(new AppError('NO_ROOM', 'Room belum ada.')), 'Room belum ada.');
  assert.equal(describeError(new Error('jaringan putus')), 'Terjadi kesalahan: jaringan putus');
  assert.equal(describeError('aneh'), 'Terjadi kesalahan yang tidak diketahui.');
  assert.equal(describeError(null), 'Terjadi kesalahan yang tidak diketahui.');

  assert.equal(
    SAMPLE_DATA,
    ['nama,tugas,jam', 'Ani,Menulis,2', 'Budi,Review,4', 'Citra,Menulis,3', 'Dina,Review,5'].join('\n')
  );
});
