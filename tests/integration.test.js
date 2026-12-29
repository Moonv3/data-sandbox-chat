/**
 * integration.test.js — Verifikasi SDD lintas modul (tanpa DOM).
 *
 * Menguji alur utama dan edge case dari SPEC.md §3.1–3.7 dan kriteria
 * penerimaan REQ.md §3 dengan merangkai session-engine, data-processor,
 * analyzer-viz, storage, dan lapis murni app.js.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AppError,
  SAMPLE_DATA,
  applyEntryAction,
  bootstrapState,
  buildRoomVizInState,
  closeActiveSessionInState,
  createRoomInState,
  deleteRoomInState,
  entryStatusOf,
  findEntry,
  findEntryReviewSnapshot,
  ingestData,
  latestClosedSession,
  reviewScopeInState,
  searchRoomData,
  selectRoomInState,
  startSessionInState,
} from '../src/app.js';
import { DataProcessorError, getCleanRows } from '../src/data-processor.js';
import { getActiveSession, SessionEngineError } from '../src/session-engine.js';
import {
  createInitialState,
  createStorage,
  rowsToCsv,
  searchMessages,
  snapshotToJson,
  snapshotToMarkdown,
} from '../src/storage.js';

const T0 = '2026-01-01T08:00:00.000Z';
const T1 = '2026-01-01T09:00:00.000Z';
const T2 = '2026-01-01T10:00:00.000Z';
const T3 = '2026-01-01T11:00:00.000Z';
const T4 = '2026-01-01T12:00:00.000Z';
const T5 = '2026-01-01T13:00:00.000Z';
const T6 = '2026-01-01T14:00:00.000Z';

// nama,jam → 2 baris valid (Ani, Dina) + 2 masalah: sel kosong & bukan angka.
const DIRTY_CSV = ['nama,jam', 'Ani,2', 'Budi,', 'Citra,abc', 'Dina,4'].join('\n');

function memoryBackend(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function seededState() {
  const { state, room } = createRoomInState(createInitialState(), {
    title: 'Daftar Tugas',
    topicType: 'tasks',
    createdAt: T0,
  });
  return { state, room };
}

function throwsCode(fn, name, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.name, name);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    return true;
  });
}

function issueReportsFor(room, entryId) {
  return room.messages.filter(
    (message) => message.kind === 'issue_report' && message.payload?.entryId === entryId
  );
}

// ---------------------------------------------------------------------------
// Alur utama end-to-end (REQ.md §3.1–3.3, §3.5)
// ---------------------------------------------------------------------------

test('end-to-end: data bersih → bermasalah (proses valid) → batal → tutup sesi → reload → cari & ekspor', () => {
  const backend = memoryBackend();
  const storage = createStorage({ backend });
  const boot = bootstrapState(storage, { now: T0 });
  assert.equal(boot.loaded.status, 'empty');
  assert.equal(boot.state.rooms.length, 1);
  assert.equal(boot.state.rooms[0].title, 'Daftar Tugas');
  let state = boot.state;

  // 1) Data bersih: sesi S-01 dibuat otomatis, langsung review + diagram.
  const clean = ingestData(state, { text: SAMPLE_DATA, at: T1 });
  state = clean.state;
  assert.equal(clean.autoStarted, true);
  assert.equal(clean.session.code, 'S-01');
  assert.equal(clean.entry.status, 'processed');
  assert.equal(clean.entry.processMode, 'all');
  assert.equal(clean.reviewMessage.kind, 'review');
  assert.ok(clean.snapshot.charts.length >= 1);
  assert.deepEqual(
    clean.messages.map((message) => message.kind),
    ['text', 'text', 'review']
  );

  // 2) Data bermasalah: dilaporkan dulu, data asli tidak diubah.
  const dirty = ingestData(state, { text: DIRTY_CSV, at: T2 });
  state = dirty.state;
  assert.equal(dirty.autoStarted, false);
  assert.equal(dirty.session.code, 'S-01');
  assert.equal(dirty.reviewMessage, null);
  assert.equal(dirty.reportMessage.kind, 'issue_report');
  assert.equal(dirty.entry.status, 'pending');
  assert.deepEqual(
    dirty.reportMessage.payload.options.map((option) => option.id),
    ['review_issues', 'process_valid_only', 'cancel']
  );
  assert.equal(dirty.reportMessage.payload.summary.byType.empty_field, 1);
  assert.equal(dirty.reportMessage.payload.summary.byType.invalid_number, 1);
  assert.equal(dirty.reportMessage.payload.summary.byType.malformed_row, 0);
  assert.equal(dirty.reportMessage.payload.summary.byType.unparsed_format, 0);
  assert.equal(dirty.entry.parsed.rows.length, 4);
  assert.equal(dirty.entry.parsed.rows[1].values.jam, '');
  assert.equal(dirty.entry.parsed.rows[2].values.jam, 'abc');
  assert.equal(getActiveSession(dirty.room).entries.length, 2);
  assert.equal(findEntryReviewSnapshot(dirty.room, dirty.entry.id), null);

  // "review_issues" hanya membuka detail di UI; aksi yang tidak ditawarkan ditolak.
  const beforeInvalid = JSON.stringify(state);
  throwsCode(
    () => applyEntryAction(state, { entryId: dirty.entry.id, action: 'review_issues', at: T2 }),
    'AppError',
    'INVALID_ACTION'
  );
  throwsCode(
    () => applyEntryAction(state, { entryId: dirty.entry.id, action: 'process', at: T2 }),
    'AppError',
    'INVALID_ACTION'
  );
  throwsCode(
    () => applyEntryAction(state, { entryId: 'entry-tidak-ada', action: 'cancel', at: T2 }),
    'AppError',
    'ENTRY_NOT_FOUND'
  );
  assert.equal(JSON.stringify(state), beforeInvalid);

  // 3) Proses hanya baris valid: data asli + masalah tetap tersimpan.
  const processed = applyEntryAction(state, {
    entryId: dirty.entry.id,
    action: 'process_valid_only',
    at: T3,
  });
  state = processed.state;
  assert.equal(processed.entry.status, 'processed');
  assert.equal(processed.entry.processMode, 'valid_only');
  assert.equal(processed.reviewMessage.kind, 'review');
  assert.equal(processed.reviewMessage.payload.entryId, dirty.entry.id);
  assert.equal(processed.snapshot.processedRowCount, 2);
  assert.equal(processed.snapshot.originalRowCount, 4);
  assert.equal(processed.snapshot.originalIssueCount, 2);
  assert.equal(processed.reviewMessage.payload.review.rowCount, 2);
  assert.match(processed.reviewMessage.content, /hanya 2 dari 4 baris valid/);
  const reportAfterProcess = issueReportsFor(processed.room, dirty.entry.id);
  assert.equal(reportAfterProcess.length, 1);
  assert.equal(reportAfterProcess[0].payload.resolved, true);
  assert.equal(reportAfterProcess[0].payload.action, 'process_valid_only');
  assert.equal(reportAfterProcess[0].payload.resolvedAt, T3);
  const storedDirty = findEntry(processed.room, dirty.entry.id).entry;
  assert.equal(storedDirty.parsed.rows.length, 4);
  assert.equal(storedDirty.parsed.rows[1].values.jam, '');
  assert.equal(storedDirty.parsed.rows[2].values.jam, 'abc');
  assert.equal(entryStatusOf(processed.room, dirty.entry.id), 'processed');
  assert.equal(
    findEntryReviewSnapshot(processed.room, dirty.entry.id).title,
    'Review Data Baris Valid — S-01'
  );
  // Aksi kedua pada entri yang sama ditolak.
  throwsCode(
    () => applyEntryAction(state, { entryId: dirty.entry.id, action: 'cancel', at: T3 }),
    'AppError',
    'INVALID_ACTION'
  );

  // 4) Entri bermasalah kedua dibatalkan: data tetap ada, laporan ditandai selesai.
  const dirty2 = ingestData(state, { text: DIRTY_CSV, at: T3 });
  state = dirty2.state;
  const canceled = applyEntryAction(state, { entryId: dirty2.entry.id, action: 'cancel', at: T4 });
  state = canceled.state;
  assert.equal(canceled.entry.status, 'canceled');
  assert.equal(canceled.entry.processMode, null);
  assert.equal(canceled.reviewMessage, null);
  assert.match(canceled.noticeMessage.content, /dibatalkan/i);
  assert.equal(canceled.entry.parsed.rows.length, 4);
  assert.equal(issueReportsFor(canceled.room, dirty2.entry.id)[0].payload.resolved, true);
  assert.equal(findEntryReviewSnapshot(canceled.room, dirty2.entry.id), null);

  // 5) Tutup sesi → snapshot tersimpan + summary_viz ke chat.
  const closed = closeActiveSessionInState(state, { at: T5 });
  state = closed.state;
  assert.equal(closed.session.code, 'S-01');
  assert.equal(closed.session.status, 'closed');
  assert.equal(closed.session.endedAt, T5);
  assert.equal(closed.snapshot.scope, 'session');
  assert.deepEqual(closed.snapshot.sessionCodes, ['S-01']);
  assert.equal(closed.snapshot.entryCount, 3);
  assert.equal(closed.snapshot.rowCount, 12);
  assert.ok(closed.snapshot.charts.length >= 1);
  assert.equal(closed.message.kind, 'summary_viz');
  assert.equal(closed.message.payload.trigger, 'session_close');
  assert.match(closed.message.content, /^Sesi S-01 diakhiri\./);
  assert.equal(getActiveSession(closed.room), null);
  assert.deepEqual(closed.session.summarySnapshot.sessionCodes, ['S-01']);
  throwsCode(
    () => closeActiveSessionInState(state, { at: T5 }),
    'AppError',
    'NO_ACTIVE_SESSION'
  );

  // 6) Persistensi & muat ulang.
  assert.deepEqual(storage.save(state), { ok: true, error: null });
  const storage2 = createStorage({ backend });
  const reloaded = storage2.load();
  assert.equal(reloaded.status, 'ok');
  assert.deepEqual(reloaded.warnings, []);
  const room = reloaded.state.rooms[0];
  assert.equal(reloaded.state.activeRoomId, closed.room.id);
  assert.equal(room.messages.length, closed.room.messages.length);
  assert.equal(room.sessions.length, 1);
  assert.equal(room.sessions[0].status, 'closed');
  assert.deepEqual(
    room.sessions[0].entries.map((entry) => entry.status),
    ['processed', 'processed', 'canceled']
  );
  assert.deepEqual(
    room.sessions[0].summarySnapshot,
    JSON.parse(JSON.stringify(closed.session.summarySnapshot))
  );
  const rebootstrap = bootstrapState(storage2);
  assert.equal(rebootstrap.seededRoom, null);
  assert.equal(rebootstrap.loaded.status, 'ok');
  assert.equal(rebootstrap.state.rooms.length, 1);

  // 7) Pencarian riwayat pesan & baris data pada state hasil reload.
  assert.ok(
    searchMessages(room.messages, 'diakhiri', {}).some((hit) => hit.message.kind === 'summary_viz')
  );
  const onlySummary = searchMessages(room.messages, '', { kinds: ['summary_viz'] });
  assert.equal(onlySummary.length, 1);
  assert.equal(onlySummary[0].message.kind, 'summary_viz');
  assert.ok(
    searchMessages(room.messages, '', { sender: 'user' }).every((hit) => hit.message.sender === 'user')
  );
  assert.ok(searchMessages(room.messages, 'Menulis').length >= 1);
  assert.equal(searchMessages(room.messages, 'menulis', { caseSensitive: true }).length, 0);

  const dataHits = searchRoomData(room, 'Ani');
  // Tiga entri (bersih, diproses valid, dibatalkan) semuanya tetap dapat dicari.
  assert.equal(dataHits.length, 3);
  assert.equal(new Set(dataHits.map((hit) => hit.entryId)).size, 3);
  assert.ok(dataHits.every((hit) => hit.sessionCode === 'S-01' && hit.matchedFields.includes('nama')));
  assert.equal(searchRoomData(room, 'ani', { caseSensitive: true }).length, 0);
  assert.equal(searchRoomData(room, '   ').length, 0);
  const budiHits = searchRoomData(room, 'Budi');
  assert.equal(budiHits.length, 3);
  // Pencarian memakai data asli: sel kosong tetap kosong pada entri bermasalah.
  assert.ok(budiHits.some((hit) => hit.row.values.jam === ''));
  assert.ok(budiHits.some((hit) => hit.row.values.jam === '4'));
  assert.throws(
    () => searchRoomData(room, 123),
    (error) => error instanceof DataProcessorError && error.code === 'INVALID_QUERY'
  );
  throwsCode(() => searchRoomData(null, 'Ani'), 'AppError', 'NO_ROOM');

  // 8) Ekspor dari state hasil reload.
  assert.equal(
    rowsToCsv(storedDirty.parsed.rows, ['nama', 'jam']),
    'nama,jam\nAni,2\nBudi,\nCitra,abc\nDina,4'
  );
  assert.equal(
    rowsToCsv(getCleanRows(storedDirty.parsed), ['nama', 'jam']),
    'nama,jam\nAni,2\nDina,4'
  );
  const markdown = snapshotToMarkdown(room.sessions[0].summarySnapshot);
  assert.ok(markdown.includes('S-01'));
  assert.ok(markdown.includes('## Interpretasi'));
  assert.ok(markdown.includes('Kelengkapan'));
  assert.deepEqual(
    JSON.parse(snapshotToJson(room.sessions[0].summarySnapshot)),
    JSON.parse(JSON.stringify(room.sessions[0].summarySnapshot))
  );

  // 9) Setelah reload: rangkum ulang S-01 & review sesi terakhir tertutup.
  const reviz = buildRoomVizInState(reloaded.state, { selector: 'S-01', at: T6 });
  assert.deepEqual(reviz.snapshot.sessionCodes, ['S-01']);
  assert.equal(reviz.message.kind, 'summary_viz');
  assert.equal(reviz.message.sessionCode, 'S-01');
  assert.equal(reviz.state.rooms[0].messages.length, room.messages.length + 1);

  const rereview = reviewScopeInState(reloaded.state, { at: T6 });
  assert.equal(rereview.message.kind, 'review');
  assert.equal(rereview.message.sessionCode, 'S-01');
  assert.equal(rereview.snapshot.scope, 'session');
  assert.ok(rereview.snapshot.charts.length >= 1);
});

// ---------------------------------------------------------------------------
// Sesi berkode unik, seleksi semua / satu / rentang (REQ.md §3.1, FR-02)
// ---------------------------------------------------------------------------

test('sesi berurutan S-01..S-03 dan seleksi semua / satu / rentang sesi', () => {
  let { state } = seededState();
  const datasets = [
    SAMPLE_DATA,
    'nama,tugas,jam\nEka,Review,1\nFajar,Menulis,9',
    'nama,tugas,jam\nGita,Review,2',
  ];
  datasets.forEach((text, index) => {
    const day = `2026-01-0${index + 1}`;
    const ingested = ingestData(state, { text, at: `${day}T09:00:00.000Z` });
    assert.equal(ingested.session.code, `S-0${index + 1}`);
    const closed = closeActiveSessionInState(ingested.state, { at: `${day}T10:00:00.000Z` });
    assert.equal(closed.snapshot.scope, 'session');
    state = closed.state;
  });
  const room = state.rooms[0];
  assert.deepEqual(
    room.sessions.map((session) => session.code),
    ['S-01', 'S-02', 'S-03']
  );
  assert.equal(latestClosedSession(room).code, 'S-03');

  const all = buildRoomVizInState(state, { selector: 'all', at: T5 });
  assert.equal(all.snapshot.scope, 'all');
  assert.deepEqual(all.snapshot.sessionCodes, ['S-01', 'S-02', 'S-03']);
  assert.equal(all.snapshot.rowCount, 4 + 2 + 1);
  assert.ok(all.snapshot.charts.length >= 1);
  assert.equal(all.message.sessionId, null);

  const single = buildRoomVizInState(state, { selector: 'S-02', at: T5 });
  assert.equal(single.snapshot.scope, 'single');
  assert.deepEqual(single.snapshot.sessionCodes, ['S-02']);
  assert.equal(single.message.sessionCode, 'S-02');

  const range = buildRoomVizInState(state, { selector: 'S-01..S-02', at: T5 });
  assert.equal(range.snapshot.scope, 'range');
  assert.deepEqual(range.snapshot.sessionCodes, ['S-01', 'S-02']);
  assert.equal(range.snapshot.rowCount, 6);
  assert.equal(range.message.sessionId, null);

  // Rentang boleh melebihi kode yang ada: hanya sesi tertutup di dalamnya yang dipilih.
  const openRange = buildRoomVizInState(state, { selector: 'S-02..S-09', at: T5 });
  assert.deepEqual(openRange.snapshot.sessionCodes, ['S-02', 'S-03']);

  // Validasi error rentang & sesi.
  throwsCode(
    () => buildRoomVizInState(state, { selector: 'S-03..S-01' }),
    'SessionEngineError',
    'INVALID_RANGE'
  );
  throwsCode(
    () => buildRoomVizInState(state, { selector: 'S-99' }),
    'SessionEngineError',
    'SESSION_NOT_FOUND'
  );
  throwsCode(
    () => buildRoomVizInState(state, { selector: 'S-70..S-80' }),
    'SessionEngineError',
    'NO_SESSIONS_SELECTED'
  );

  // Kode sesi tidak dipakai ulang; sesi aktif tidak ikut rangkuman.
  const started = startSessionInState(state, { at: T5 });
  assert.equal(started.session.code, 'S-04');
  assert.equal(started.message.kind, 'text');
  assert.equal(started.message.payload.event, 'session_started');
  throwsCode(() => startSessionInState(started.state), 'SessionEngineError', 'SESSION_ACTIVE');

  const withActive = buildRoomVizInState(started.state, { selector: 'S-01..S-04', at: T6 });
  assert.deepEqual(withActive.snapshot.sessionCodes, ['S-01', 'S-02', 'S-03']);
  throwsCode(
    () => buildRoomVizInState(started.state, { selector: 'S-04', at: T6 }),
    'SessionEngineError',
    'SESSION_NOT_CLOSED'
  );
  throwsCode(
    () => buildRoomVizInState(started.state, { selector: 'S-04..S-04', at: T6 }),
    'SessionEngineError',
    'NO_SESSIONS_SELECTED'
  );
});

test('reviewScopeInState: sesi aktif, sesi tertutup terakhir, selector, dan tanpa sesi', () => {
  const { state: empty } = seededState();
  throwsCode(() => reviewScopeInState(empty, { at: T1 }), 'AppError', 'NO_SESSIONS');
  throwsCode(
    () => reviewScopeInState(empty, { selector: 'all', at: T1 }),
    'SessionEngineError',
    'NO_SESSIONS_SELECTED'
  );

  const s1 = startSessionInState(empty, { at: T1 });
  const revActive = reviewScopeInState(s1.state, { at: T2 });
  assert.equal(revActive.message.kind, 'review');
  assert.equal(revActive.message.sessionCode, 'S-01');
  assert.equal(revActive.snapshot.scope, 'session');
  assert.equal(revActive.snapshot.review.rowCount, 0);
  assert.equal(revActive.message.payload.trigger, 'session_review');

  const closed = closeActiveSessionInState(s1.state, { at: T2 });
  const revClosed = reviewScopeInState(closed.state, { at: T3 });
  assert.equal(revClosed.message.sessionCode, 'S-01');
  assert.equal(revClosed.snapshot.scope, 'session');

  // Selector eksplisit memakai aturan buildRoomSummary (hanya sesi tertutup).
  const revSelector = reviewScopeInState(closed.state, { selector: 'all', at: T4 });
  assert.equal(revSelector.message.kind, 'review');
  assert.equal(revSelector.snapshot.scope, 'all');
  assert.deepEqual(revSelector.snapshot.sessionCodes, ['S-01']);
  assert.equal(revSelector.message.payload.trigger, 'room_review');
  assert.equal(revSelector.message.sessionId, null);
});

// ---------------------------------------------------------------------------
// Edge case input data (REQ.md §3.2, FR-03, FR-04)
// ---------------------------------------------------------------------------

test('edge case input: kosong/gagal tidak mengubah state; JSON, baris teks, dan file diproses benar', () => {
  const { state } = seededState();
  const baseline = JSON.stringify(state);

  throwsCode(() => ingestData(state, { text: '   \n\t ', at: T1 }), 'DataProcessorError', 'EMPTY_INPUT');
  throwsCode(() => ingestData(state, { text: null, at: T1 }), 'DataProcessorError', 'INVALID_INPUT');
  throwsCode(() => ingestData(state, { text: SAMPLE_DATA, format: 'xlsx', at: T1 }), 'DataProcessorError', 'INVALID_OPTION');
  assert.equal(JSON.stringify(state), baseline);
  assert.equal(state.rooms[0].sessions.length, 0);
  assert.equal(state.rooms[0].messages.length, 0);

  // JSON objek tunggal → 1 baris, bersih, langsung review.
  const jsonObj = ingestData(state, { text: '{"nama":"Ani","jam":2}', at: T1 });
  assert.equal(jsonObj.parsed.format, 'json');
  assert.deepEqual(jsonObj.parsed.columns, ['nama', 'jam']);
  assert.equal(jsonObj.entry.status, 'processed');
  assert.equal(jsonObj.entry.source, 'text');
  assert.equal(jsonObj.entry.fileName, null);

  // JSON array + file: kind "file", nama file tersimpan, source "file".
  const jsonFile = ingestData(jsonObj.state, {
    text: '[{"nama":"Budi","jam":4},{"nama":"Citra","jam":3}]',
    fileName: '  jam.json  ',
    source: 'file',
    at: T2,
  });
  assert.equal(jsonFile.entry.source, 'file');
  assert.equal(jsonFile.entry.fileName, 'jam.json');
  assert.equal(jsonFile.dataMessage.kind, 'file');
  assert.equal(jsonFile.dataMessage.payload.fileName, 'jam.json');
  assert.equal(jsonFile.reviewMessage.payload.entryId, jsonFile.entry.id);
  assert.equal(jsonFile.autoStarted, false); // memakai sesi aktif S-01

  // Teks baris/log (lines) → 3 baris, bersih.
  const lines = ingestData(jsonFile.state, { text: 'satu\ndua\ntiga', at: T3 });
  assert.equal(lines.parsed.format, 'lines');
  assert.equal(lines.parsed.rows.length, 3);
  assert.equal(lines.entry.status, 'processed');
  assert.equal(getActiveSession(lines.room).entries.length, 3);

  // File dengan nama kosong/spasi → null, tetap diproses sebagai teks.
  const blankName = ingestData(lines.state, {
    text: 'nama,jam\nDina,5',
    fileName: '   ',
    source: 'file',
    at: T4,
  });
  assert.equal(blankName.entry.fileName, null);
  assert.equal(blankName.dataMessage.payload.fileName, null);
  assert.equal(blankName.entry.status, 'processed');

  // JSON rusak → hanya dilaporkan (unparsed_format), tidak diproses; hanya opsi tinjau/batal.
  const broken = ingestData(blankName.state, { text: '{"nama": ', at: T5 });
  assert.equal(broken.reportMessage.kind, 'issue_report');
  assert.equal(broken.entry.status, 'pending');
  assert.equal(broken.entry.parsed.rows.length, 0);
  assert.ok(broken.entry.parsed.issues.some((issue) => issue.issueType === 'unparsed_format'));
  assert.deepEqual(
    broken.reportMessage.payload.options.map((option) => option.id),
    ['review_issues', 'cancel']
  );
  throwsCode(
    () => applyEntryAction(broken.state, { entryId: broken.entry.id, action: 'process_valid_only', at: T5 }),
    'AppError',
    'INVALID_ACTION'
  );
  throwsCode(
    () => applyEntryAction(broken.state, { entryId: broken.entry.id, action: 'process', at: T5 }),
    'AppError',
    'INVALID_ACTION'
  );
  const canceledBroken = applyEntryAction(broken.state, {
    entryId: broken.entry.id,
    action: 'cancel',
    at: T5,
  });
  assert.equal(canceledBroken.entry.status, 'canceled');
  assert.equal(canceledBroken.entry.rawText, '{"nama": ');
});

test('dua entri bermasalah: tindakan hanya menyelesaikan laporan milik entri sendiri', () => {
  const { state } = seededState();
  const first = ingestData(state, { text: DIRTY_CSV, at: T1 });
  const second = ingestData(first.state, { text: DIRTY_CSV, at: T2 });
  assert.equal(second.autoStarted, false);
  assert.equal(getActiveSession(second.room).entries.length, 2);
  assert.equal(issueReportsFor(second.room, first.entry.id)[0].payload.resolved, false);
  assert.equal(issueReportsFor(second.room, second.entry.id)[0].payload.resolved, false);

  const acted = applyEntryAction(second.state, {
    entryId: first.entry.id,
    action: 'process_valid_only',
    at: T3,
  });
  assert.equal(issueReportsFor(acted.room, first.entry.id)[0].payload.resolved, true);
  assert.equal(acted.room.messages.filter((m) => m.kind === 'issue_report').length, 2);
  assert.equal(issueReportsFor(acted.room, second.entry.id)[0].payload.resolved, false);
  assert.equal(entryStatusOf(acted.room, second.entry.id), 'pending');
  assert.equal(entryStatusOf(acted.room, first.entry.id), 'processed');

  // Menutup sesi tetap aman meski masih ada entri pending: data mentah ikut tersimpan.
  const closed = closeActiveSessionInState(acted.state, { at: T4 });
  assert.equal(closed.snapshot.entryCount, 2);
  assert.equal(closed.snapshot.rowCount, 8);
  assert.equal(closed.snapshot.review.issues.byType.empty_field, 2);
  assert.equal(closed.snapshot.review.issues.byType.invalid_number, 2);
  assert.equal(issueReportsFor(closed.room, second.entry.id)[0].payload.resolved, false);
  assert.equal(entryStatusOf(closed.room, 'entry-tidak-ada'), 'unknown');
  assert.equal(findEntry(closed.room, 'entry-tidak-ada'), null);
  // Entri pending yang belum ditindaklanjuti tidak bisa diproses setelah sesi ditutup
  // lewat aksi UI? State tetap mengizinkan karena datanya utuh; pastikan data asli ada.
  assert.equal(findEntry(closed.room, second.entry.id).entry.parsed.rows.length, 4);
});

// ---------------------------------------------------------------------------
// Manajemen room (FR-01)
// ---------------------------------------------------------------------------

test('manajemen room: isolasi kode sesi, topik kustom, hapus room, dan tanpa room aktif', () => {
  const first = createRoomInState(createInitialState(), {
    title: 'Daftar Tugas',
    topicType: 'tasks',
    createdAt: T0,
  });
  const ingestedA = ingestData(first.state, { text: SAMPLE_DATA, at: T1 });
  assert.equal(ingestedA.session.code, 'S-01');

  // Room kedua dengan topik kustom → kode sesi mulai dari S-01 lagi (per room).
  const second = createRoomInState(ingestedA.state, {
    title: 'Kalori Harian',
    topicType: 'kalori',
    createdAt: T1,
  });
  assert.equal(second.state.activeRoomId, second.room.id);
  assert.equal(second.state.rooms.length, 2);
  const ingestedB = ingestData(second.state, {
    text: 'nama,menu,kalori\nAni,Nasi Goreng,450\nBudi,Soto,320',
    at: T2,
  });
  assert.equal(ingestedB.session.code, 'S-01');
  assert.equal(ingestedB.room.id, second.room.id);
  assert.equal(getSessionCodeSafe(ingestedB.room), 'S-01');
  assert.equal(ingestedB.state.rooms[0].sessions.length, 1);
  assert.equal(ingestedB.state.rooms[0].messages.length, 3); // room pertama tidak tersentuh

  // Validasi pembuatan room.
  throwsCode(
    () => createRoomInState(ingestedB.state, { title: '   ', topicType: 'custom' }),
    'SessionEngineError',
    'INVALID_TITLE'
  );
  throwsCode(
    () => createRoomInState(ingestedB.state, { title: 'X', topicType: '' }),
    'SessionEngineError',
    'INVALID_TOPIC_TYPE'
  );

  // Pilih room & isolasi data.
  const backToFirst = selectRoomInState(ingestedB.state, first.room.id);
  assert.equal(backToFirst.activeRoomId, first.room.id);
  throwsCode(() => selectRoomInState(backToFirst, 'room-tidak-ada'), 'AppError', 'ROOM_NOT_FOUND');
  const firstRoom = requireRoom(backToFirst, first.room.id);
  const secondRoom = requireRoom(backToFirst, second.room.id);
  const searchFirst = searchRoomData(firstRoom, 'Ani');
  assert.equal(searchFirst.length, 1);
  assert.equal(searchFirst[0].sessionCode, 'S-01');
  // Data antar-room terisolasi: "Soto" hanya ada di room kedua, "Menulis" hanya di room pertama.
  assert.equal(searchRoomData(firstRoom, 'Soto').length, 0);
  assert.equal(searchRoomData(secondRoom, 'Menulis').length, 0);
  assert.equal(searchRoomData(secondRoom, 'Soto').length, 1);
  assert.equal(searchRoomData(secondRoom, 'Ani').length, 1);

  // Hapus room kedua (bukan room aktif) → room aktif tetap.
  const afterDeleteSecond = deleteRoomInState(backToFirst, second.room.id);
  assert.equal(afterDeleteSecond.rooms.length, 1);
  assert.equal(afterDeleteSecond.activeRoomId, first.room.id);
  throwsCode(() => deleteRoomInState(afterDeleteSecond, second.room.id), 'AppError', 'ROOM_NOT_FOUND');

  // Hapus room terakhir → tidak ada room aktif; semua aksi memberi error jelas.
  const empty = deleteRoomInState(afterDeleteSecond, first.room.id);
  assert.equal(empty.rooms.length, 0);
  assert.equal(empty.activeRoomId, null);
  throwsCode(() => ingestData(empty, { text: SAMPLE_DATA }), 'AppError', 'NO_ROOM');
  throwsCode(() => startSessionInState(empty), 'AppError', 'NO_ROOM');
  throwsCode(() => closeActiveSessionInState(empty), 'AppError', 'NO_ROOM');
  throwsCode(() => buildRoomVizInState(empty, { selector: 'all' }), 'AppError', 'NO_ROOM');
  throwsCode(() => reviewScopeInState(empty), 'AppError', 'NO_ROOM');

  // Membuat room lagi memulihkan alur & kode sesi mulai dari S-01.
  const fresh = createRoomInState(empty, { title: 'Baru', topicType: 'completed_todo', createdAt: T3 });
  assert.equal(fresh.state.activeRoomId, fresh.room.id);
  const reIngest = ingestData(fresh.state, { text: SAMPLE_DATA, at: T4 });
  assert.equal(reIngest.session.code, 'S-01');
});

function requireRoom(state, roomId) {
  const room = state.rooms.find((item) => item.id === roomId);
  assert.ok(room, `room ${roomId} harus ada`);
  return room;
}

function getSessionCodeSafe(room) {
  return getActiveSession(room)?.code ?? null;
}

// ---------------------------------------------------------------------------
// Sesi kosong & kondisi batas siklus sesi
// ---------------------------------------------------------------------------

test('sesi tanpa entri dapat diakhiri dengan snapshot aman; mulai/akhiri ganda ditolak', () => {
  const { state } = seededState();
  throwsCode(() => closeActiveSessionInState(state, { at: T1 }), 'AppError', 'NO_ACTIVE_SESSION');

  const started = startSessionInState(state, { at: T1 });
  const closed = closeActiveSessionInState(started.state, { at: T2 });
  assert.equal(closed.session.code, 'S-01');
  assert.equal(closed.snapshot.entryCount, 0);
  assert.equal(closed.snapshot.rowCount, 0);
  assert.equal(closed.snapshot.columnCount, 0);
  assert.deepEqual(closed.snapshot.charts, []);
  assert.equal(closed.message.kind, 'summary_viz');
  assert.match(closed.message.content, /Sesi S-01 diakhiri\./);
  assert.equal(closed.snapshot.review.rowCount, 0);
  assert.deepEqual(latestClosedSession(closed.room).summarySnapshot.sessionCodes, ['S-01']);

  // Ekspor snapshot kosong tetap berfungsi.
  const md = snapshotToMarkdown(closed.session.summarySnapshot);
  assert.ok(md.includes('S-01'));
  assert.ok(md.includes('## Interpretasi'));
  assert.doesNotThrow(() => JSON.parse(snapshotToJson(closed.session.summarySnapshot)));
});

// ---------------------------------------------------------------------------
// Ketahanan penyimpanan (NFR-03)
// ---------------------------------------------------------------------------

test('storage korup/rusak dipulihkan tanpa crash dan aplikasi tetap dapat dipakai', () => {
  // a) JSON rusak → state kosong + peringatan, lalu room contoh disemai ulang.
  const corruptBackend = memoryBackend({ 'data-sandbox-chat:v1': '{bukan json' });
  const corruptStorage = createStorage({ backend: corruptBackend });
  const fromCorrupt = bootstrapState(corruptStorage, { now: T0 });
  assert.equal(fromCorrupt.loaded.status, 'corrupt');
  assert.equal(fromCorrupt.loaded.warnings.length, 1);
  assert.ok(fromCorrupt.seededRoom);
  assert.equal(fromCorrupt.state.rooms.length, 1);
  assert.equal(fromCorrupt.state.rooms[0].title, 'Daftar Tugas');
  // State yang sudah disemai langsung tersimpan sehingga muat berikutnya bersih.
  const secondLoad = createStorage({ backend: corruptBackend }).load();
  assert.equal(secondLoad.status, 'ok');
  assert.equal(secondLoad.state.rooms.length, 1);

  // b) State sebagian rusak → diperbaiki dengan peringatan; room tetap bisa dipakai.
  const partial = JSON.stringify({
    version: 1,
    rooms: [
      { id: 'r1', title: 'Rusak Sebagian', sessions: 'oops', messages: [] },
      { id: 'r2', title: 'Duplikat', sessions: [] },
    ],
    activeRoomId: 'r2',
  });
  const repairBackend = memoryBackend({ 'data-sandbox-chat:v1': partial });
  const repairStorage = createStorage({ backend: repairBackend });
  const repaired = repairStorage.load();
  assert.equal(repaired.status, 'repaired');
  assert.ok(repaired.warnings.some((warning) => /Daftar sesi room "Rusak Sebagian" rusak/.test(warning)));
  assert.equal(repaired.state.rooms.length, 2);
  assert.deepEqual(repaired.state.rooms[0].sessions, []);
  assert.equal(repaired.state.activeRoomId, 'r2');

  const chosen = selectRoomInState(repaired.state, 'r1');
  const ingested = ingestData(chosen, { text: DIRTY_CSV, at: T1 });
  assert.equal(ingested.session.code, 'S-01');
  assert.equal(ingested.entry.status, 'pending');
  assert.ok(ingested.reportMessage);
  assert.equal(repairStorage.save(ingested.state).ok, true);
  const afterSave = repairStorage.load();
  assert.equal(afterSave.status, 'ok');
  assert.equal(afterSave.state.rooms[0].sessions.length, 1);
  assert.equal(afterSave.state.rooms[0].sessions[0].entries.length, 1);

  // c) activeRoomId yang tidak ada direset tanpa crash.
  const staleActive = JSON.stringify({
    version: 1,
    rooms: [{ id: 'r1', title: 'Satu-satunya', sessions: [], messages: [] }],
    activeRoomId: 'hilang',
  });
  const stale = createStorage({ backend: memoryBackend({ 'data-sandbox-chat:v1': staleActive }) }).load();
  assert.equal(stale.status, 'repaired');
  assert.equal(stale.state.activeRoomId, null);
  assert.ok(stale.warnings.some((warning) => /Room aktif yang tersimpan tidak ditemukan/.test(warning)));
  throwsCode(() => ingestData(stale.state, { text: SAMPLE_DATA }), 'AppError', 'NO_ROOM');
  const picked = selectRoomInState(stale.state, 'r1');
  assert.equal(ingestData(picked, { text: SAMPLE_DATA, at: T2 }).session.code, 'S-01');
});

test('storage.load tidak pernah melempar untuk backend yang error', () => {
  const brokenBackend = {
    getItem() {
      throw new Error('disk rusak');
    },
    setItem() {
      throw new Error('penuh');
    },
    removeItem() {
      throw new Error('gagal');
    },
  };
  const storage = createStorage({ backend: brokenBackend });
  const loaded = storage.load();
  assert.equal(loaded.status, 'unavailable');
  assert.equal(loaded.state.rooms.length, 0);
  assert.ok(loaded.warnings[0].includes('disk rusak'));
  const saved = storage.save({ version: 1, rooms: [], activeRoomId: null });
  assert.equal(saved.ok, false);
  assert.ok(saved.error.includes('penuh'));

  // Kode error AppError tetap dikenali describeError.
  const err = new AppError('NO_ROOM', 'Belum ada room aktif.');
  assert.equal(err.name, 'AppError');
  assert.equal(typeof SessionEngineError, 'function');
});
