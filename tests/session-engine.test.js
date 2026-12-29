import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SessionEngineError,
  appendEntry,
  closeSession,
  createRoom,
  getActiveSession,
  getSessionByCode,
  normalizeSessionCode,
  parseSessionRange,
  selectSessions,
  startSession,
} from '../src/session-engine.js';

const T0 = '2026-01-01T08:00:00.000Z';
const T1 = '2026-01-01T09:00:00.000Z';
const T2 = '2026-01-01T10:00:00.000Z';
const T3 = '2026-01-01T11:00:00.000Z';

function makeRoom(overrides = {}) {
  return createRoom({
    id: 'room-1',
    title: 'Daftar Tugas',
    topicType: 'tasks',
    createdAt: T0,
    ...overrides,
  });
}

/** Memulai lalu menutup satu sesi; mengembalikan room baru. */
function addClosedSession(room, { startedAt = T0, endedAt = T1, snapshot = null } = {}) {
  const started = startSession(room, { startedAt });
  const active = getActiveSession(started);
  return closeSession(started, active.sessionId, snapshot, { endedAt });
}

/** Room dengan S-01, S-02, S-03 tertutup dan S-04 aktif. */
function roomWithThreeClosedAndOneActive() {
  let room = makeRoom();
  room = addClosedSession(room, { startedAt: T0, endedAt: T1 });
  room = addClosedSession(room, { startedAt: T1, endedAt: T2 });
  room = addClosedSession(room, { startedAt: T2, endedAt: T3 });
  room = startSession(room, { startedAt: T3 });
  return room;
}

function throwsCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SessionEngineError, `error harus SessionEngineError, dapat: ${error}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0, 'pesan error harus jelas');
    return true;
  });
}

// ---------------------------------------------------------------------------
// createRoom
// ---------------------------------------------------------------------------

test('createRoom membuat room sesuai model ChatRoom', () => {
  const room = makeRoom();

  assert.equal(room.id, 'room-1');
  assert.equal(room.title, 'Daftar Tugas');
  assert.equal(room.topicType, 'tasks');
  assert.deepEqual(room.sessions, []);
  assert.deepEqual(room.messages, []);
  assert.equal(room.createdAt, T0);
  assert.equal(room.nextSessionNumber, 1);
});

test('createRoom memangkas judul dan memakai nilai bawaan', () => {
  const room = createRoom({ title: '  Kalori Harian  ' });

  assert.equal(room.title, 'Kalori Harian');
  assert.equal(room.topicType, 'custom');
  assert.equal(typeof room.id, 'string');
  assert.ok(room.id.length > 0);
  assert.ok(!Number.isNaN(Date.parse(room.createdAt)));
});

test('createRoom menghasilkan id unik untuk dua room', () => {
  const a = createRoom({ title: 'A' });
  const b = createRoom({ title: 'B' });
  assert.notEqual(a.id, b.id);
});

test('createRoom menolak input tidak valid', () => {
  throwsCode(() => createRoom(), 'INVALID_TITLE');
  throwsCode(() => createRoom({ title: '   ' }), 'INVALID_TITLE');
  throwsCode(() => createRoom({ title: 'X', topicType: '' }), 'INVALID_TOPIC_TYPE');
  throwsCode(() => createRoom({ title: 'X', id: '  ' }), 'INVALID_ROOM_ID');
});

// ---------------------------------------------------------------------------
// startSession / getActiveSession
// ---------------------------------------------------------------------------

test('startSession membuat sesi aktif pertama dengan kode S-01 tanpa memutasi room lama', () => {
  const room = makeRoom();
  const started = startSession(room, { startedAt: T0 });

  assert.equal(room.sessions.length, 0, 'room lama tidak boleh berubah');
  assert.equal(started.sessions.length, 1);

  const session = started.sessions[0];
  assert.equal(session.code, 'S-01');
  assert.equal(session.roomId, 'room-1');
  assert.equal(session.status, 'active');
  assert.equal(session.startedAt, T0);
  assert.equal(session.endedAt, null);
  assert.deepEqual(session.entries, []);
  assert.equal(session.summarySnapshot, null);
  assert.equal(typeof session.sessionId, 'string');
  assert.ok(session.sessionId.length > 0);
  assert.equal(getActiveSession(started), session);
  assert.equal(getActiveSession(room), null);
  assert.equal(started.nextSessionNumber, 2);
});

test('kode sesi berurutan S-01, S-02, S-03 setelah setiap sesi ditutup', () => {
  let room = makeRoom();
  room = addClosedSession(room);
  room = addClosedSession(room);
  room = addClosedSession(room);

  assert.deepEqual(
    room.sessions.map((session) => session.code),
    ['S-01', 'S-02', 'S-03']
  );
  assert.equal(startSession(room).sessions.at(-1).code, 'S-04');
});

test('startSession menolak bila masih ada sesi aktif', () => {
  const started = startSession(makeRoom(), { startedAt: T0 });
  const active = getActiveSession(started);

  throwsCode(() => startSession(started), 'SESSION_ACTIVE');
  assert.throws(() => startSession(started), new RegExp(active.code));
  assert.equal(started.sessions.length, 1, 'room tidak boleh berubah saat ditolak');
});

test('startSession tetap memberi kode baru walau sesi di tengah atau terakhir dihapus', () => {
  let room = makeRoom();
  room = addClosedSession(room);
  room = addClosedSession(room);
  room = addClosedSession(room);

  // Hapus sesi terakhir (S-03): penghitung nextSessionNumber mencegah kode dipakai ulang.
  const withoutLast = { ...room, sessions: room.sessions.filter((s) => s.code !== 'S-03') };
  const nextAfterLast = startSession(withoutLast);
  assert.equal(nextAfterLast.sessions.at(-1).code, 'S-04');

  // Hapus sesi tengah (S-02).
  const withoutMiddle = { ...room, sessions: room.sessions.filter((s) => s.code !== 'S-02') };
  const nextAfterMiddle = startSession(withoutMiddle);
  assert.equal(nextAfterMiddle.sessions.at(-1).code, 'S-04');
});

test('startSession menghitung kode dari sesi yang ada bila nextSessionNumber tidak tersimpan', () => {
  let room = makeRoom();
  room = addClosedSession(room);
  room = addClosedSession(room);

  // Simulasikan room lama tanpa field nextSessionNumber, berisi S-01 dan S-02.
  const { nextSessionNumber, ...legacy } = room;
  void nextSessionNumber;
  assert.deepEqual(
    legacy.sessions.map((s) => s.code),
    ['S-01', 'S-02']
  );
  const next = startSession(legacy);
  assert.equal(next.sessions.at(-1).code, 'S-03');
});

// ---------------------------------------------------------------------------
// closeSession
// ---------------------------------------------------------------------------

test('closeSession menutup sesi, menyimpan endedAt dan summarySnapshot, tanpa memutasi room lama', () => {
  const started = startSession(makeRoom(), { startedAt: T0 });
  const active = getActiveSession(started);
  const snapshot = { totalEntries: 3, chart: { type: 'bar' } };

  const closed = closeSession(started, active.sessionId, snapshot, { endedAt: T1 });
  const session = closed.sessions[0];

  assert.equal(session.status, 'closed');
  assert.equal(session.endedAt, T1);
  assert.equal(session.summarySnapshot, snapshot);
  assert.equal(started.sessions[0].status, 'active', 'room lama harus tetap aktif');
  assert.equal(started.sessions[0].endedAt, null);
  assert.equal(getActiveSession(closed), null);
});

test('closeSession memakai nilai bawaan: snapshot null dan endedAt waktu sekarang', () => {
  const started = startSession(makeRoom(), { startedAt: T0 });
  const active = getActiveSession(started);

  const closed = closeSession(started, active.sessionId);
  const session = closed.sessions[0];

  assert.equal(session.summarySnapshot, null);
  assert.ok(!Number.isNaN(Date.parse(session.endedAt)));
  assert.ok(Date.parse(session.endedAt) >= Date.parse(T0));
});

test('closeSession menolak sesi yang sudah ditutup, tidak dikenal, dan snapshot tidak valid', () => {
  const started = startSession(makeRoom(), { startedAt: T0 });
  const active = getActiveSession(started);
  const closed = closeSession(started, active.sessionId, null, { endedAt: T1 });

  throwsCode(() => closeSession(closed, active.sessionId), 'SESSION_NOT_ACTIVE');
  throwsCode(() => closeSession(started, 'sesi-tidak-ada'), 'SESSION_NOT_FOUND');
  throwsCode(() => closeSession(started, active.sessionId, []), 'INVALID_SNAPSHOT');
  throwsCode(() => closeSession(started, active.sessionId, 'ringkasan'), 'INVALID_SNAPSHOT');
  assert.equal(started.sessions[0].status, 'active', 'penolakan tidak boleh mengubah sesi aktif');
});

// ---------------------------------------------------------------------------
// appendEntry
// ---------------------------------------------------------------------------

test('appendEntry mencatat entri ke sesi aktif secara immutable', () => {
  const started = startSession(makeRoom(), { startedAt: T0 });
  const once = appendEntry(started, { task: 'Menulis laporan', jam: 2 });
  const twice = appendEntry(once, { task: 'Review kode', jam: 1 });

  assert.equal(started.sessions[0].entries.length, 0);
  assert.equal(once.sessions[0].entries.length, 1);
  assert.deepEqual(twice.sessions[0].entries, [
    { task: 'Menulis laporan', jam: 2 },
    { task: 'Review kode', jam: 1 },
  ]);
  assert.equal(once.sessions[0].entries[0].task, 'Menulis laporan', 'snapshot sebelumnya tidak boleh berubah');
  assert.equal(twice.sessions[0].status, 'active');
});

test('appendEntry menolak bila tidak ada sesi aktif, entri undefined, atau sesi sudah ditutup', () => {
  const room = makeRoom();
  throwsCode(() => appendEntry(room, { a: 1 }), 'NO_ACTIVE_SESSION');
  throwsCode(() => appendEntry(room, undefined), 'INVALID_ENTRY');

  const started = startSession(room, { startedAt: T0 });
  throwsCode(() => appendEntry(started, undefined), 'INVALID_ENTRY');

  const closed = closeSession(started, getActiveSession(started).sessionId, null, { endedAt: T1 });
  throwsCode(() => appendEntry(closed, { a: 1 }), 'NO_ACTIVE_SESSION');

  const second = startSession(closed, { startedAt: T1 });
  const edited = appendEntry(second, { a: 1 });
  assert.deepEqual(edited.sessions[0].entries, [], 'entri hanya masuk ke sesi aktif, bukan sesi tertutup');
  assert.deepEqual(edited.sessions[1].entries, [{ a: 1 }]);
});

// ---------------------------------------------------------------------------
// normalizeSessionCode / parseSessionRange
// ---------------------------------------------------------------------------

test('normalizeSessionCode menormalkan variasi penulisan kode', () => {
  assert.equal(normalizeSessionCode('S-01'), 'S-01');
  assert.equal(normalizeSessionCode('s-1'), 'S-01');
  assert.equal(normalizeSessionCode('  S-7  '), 'S-07');
  assert.equal(normalizeSessionCode('S100'), 'S-100');
  assert.equal(normalizeSessionCode('s-009'), 'S-09');
});

test('normalizeSessionCode menolak kode tidak valid', () => {
  for (const bad of ['', '   ', 'S-', 'X-01', 'S-0', 'S-abc', 'S-01a', null, undefined, 1]) {
    throwsCode(() => normalizeSessionCode(bad), 'INVALID_SESSION_CODE');
  }
});

test('parseSessionRange mengurai rentang dan menormalkan batasnya', () => {
  assert.deepEqual(parseSessionRange('S-01..S-03'), {
    from: 'S-01',
    to: 'S-03',
    fromNumber: 1,
    toNumber: 3,
  });
  assert.deepEqual(parseSessionRange(' s-1 .. S-3 '), {
    from: 'S-01',
    to: 'S-03',
    fromNumber: 1,
    toNumber: 3,
  });
  assert.deepEqual(parseSessionRange('S-02..S-02'), {
    from: 'S-02',
    to: 'S-02',
    fromNumber: 2,
    toNumber: 2,
  });
});

test('parseSessionRange menolak format salah, kosong, ganda, dan urutan terbalik', () => {
  for (const bad of ['S-01', '', 'S-01..', '..S-03', 'S-01...S-03', 'S-01..S-02..S-03', 123, null]) {
    throwsCode(() => parseSessionRange(bad), 'INVALID_RANGE');
  }
  throwsCode(() => parseSessionRange('S-03..S-01'), 'INVALID_RANGE');
});

// ---------------------------------------------------------------------------
// getSessionByCode
// ---------------------------------------------------------------------------

test('getSessionByCode menemukan sesi dengan kode ternormalisasi atau null', () => {
  const room = roomWithThreeClosedAndOneActive();

  assert.equal(getSessionByCode(room, 's-2')?.code, 'S-02');
  assert.equal(getSessionByCode(room, 'S-04')?.status, 'active');
  assert.equal(getSessionByCode(room, 'S-99'), null);
  throwsCode(() => getSessionByCode(room, 'X-01'), 'INVALID_SESSION_CODE');
});

// ---------------------------------------------------------------------------
// selectSessions
// ---------------------------------------------------------------------------

test('selectSessions mode all mengembalikan semua sesi tertutup, terurut naik, melewati sesi aktif', () => {
  const room = roomWithThreeClosedAndOneActive();
  const selected = selectSessions(room, 'all');

  assert.deepEqual(
    selected.map((s) => s.code),
    ['S-01', 'S-02', 'S-03']
  );
  assert.ok(selected.every((s) => s.status === 'closed'));
  assert.deepEqual(
    selectSessions(room, { mode: 'all' }).map((s) => s.code),
    ['S-01', 'S-02', 'S-03']
  );

  // Urutan penyimpanan acak tetap menghasilkan urutan kode naik.
  const shuffled = { ...room, sessions: [...room.sessions].reverse() };
  assert.deepEqual(
    selectSessions(shuffled, 'all').map((s) => s.code),
    ['S-01', 'S-02', 'S-03']
  );
});

test('selectSessions mode single menerima string maupun objek dan menormalkan kode', () => {
  const room = roomWithThreeClosedAndOneActive();

  const byString = selectSessions(room, 'S-02');
  assert.equal(byString.length, 1);
  assert.equal(byString[0].code, 'S-02');
  assert.equal(byString[0].sessionId, room.sessions[1].sessionId);

  assert.equal(selectSessions(room, { mode: 'single', code: 's-1' })[0].code, 'S-01');
});

test('selectSessions mode single menolak sesi aktif, kode tak dikenal, dan kode tidak valid', () => {
  const room = roomWithThreeClosedAndOneActive();

  throwsCode(() => selectSessions(room, 'S-04'), 'SESSION_NOT_CLOSED');
  throwsCode(() => selectSessions(room, { mode: 'single', code: 'S-04' }), 'SESSION_NOT_CLOSED');
  throwsCode(() => selectSessions(room, 'S-09'), 'SESSION_NOT_FOUND');
  throwsCode(() => selectSessions(room, 'bukan-kode'), 'INVALID_SESSION_CODE');
  throwsCode(() => selectSessions(room, { mode: 'single' }), 'INVALID_SESSION_CODE');
});

test('selectSessions mode range memilih sesi tertutup dalam rentang, inklusif', () => {
  const room = roomWithThreeClosedAndOneActive();

  assert.deepEqual(
    selectSessions(room, 'S-01..S-03').map((s) => s.code),
    ['S-01', 'S-02', 'S-03']
  );
  assert.deepEqual(
    selectSessions(room, 'S-02..S-02').map((s) => s.code),
    ['S-02']
  );
  assert.deepEqual(
    selectSessions(room, { mode: 'range', from: 's-2', to: 'S-3' }).map((s) => s.code),
    ['S-02', 'S-03']
  );
  // S-04 aktif berada di dalam rentang: dilewati, bukan error.
  assert.deepEqual(
    selectSessions(room, 'S-03..S-04').map((s) => s.code),
    ['S-03']
  );
});

test('selectSessions mode range menolak rentang terbalik, tanpa sesi tertutup, dan format salah', () => {
  const room = roomWithThreeClosedAndOneActive();

  throwsCode(() => selectSessions(room, 'S-03..S-01'), 'INVALID_RANGE');
  throwsCode(() => selectSessions(room, { mode: 'range', from: 'S-03', to: 'S-01' }), 'INVALID_RANGE');
  throwsCode(() => selectSessions(room, 'S-05..S-07'), 'NO_SESSIONS_SELECTED');
  throwsCode(() => selectSessions(room, 'S-04..S-04'), 'NO_SESSIONS_SELECTED');
  throwsCode(() => selectSessions(room, { mode: 'range', from: 'S-01' }), 'INVALID_RANGE');
  throwsCode(() => selectSessions(room, 'S-01..S-02..S-03'), 'INVALID_RANGE');
});

test('selectSessions menolak room kosong dan selector tidak dikenal tanpa memutasi room', () => {
  const empty = makeRoom();

  throwsCode(() => selectSessions(empty, 'all'), 'NO_SESSIONS_SELECTED');
  throwsCode(() => selectSessions(empty, 'S-01..S-02'), 'NO_SESSIONS_SELECTED');
  throwsCode(() => selectSessions(empty, 'S-01'), 'SESSION_NOT_FOUND');

  const room = roomWithThreeClosedAndOneActive();
  throwsCode(() => selectSessions(room, {}), 'INVALID_SELECTOR');
  throwsCode(() => selectSessions(room, { mode: 'lain' }), 'INVALID_SELECTOR');
  throwsCode(() => selectSessions(room, undefined), 'INVALID_SELECTOR');
  throwsCode(() => selectSessions(room, 42), 'INVALID_SELECTOR');
  assert.equal(room.sessions.length, 4, 'room tidak boleh berubah oleh seleksi');
  assert.equal(getActiveSession(room)?.code, 'S-04');
});

// ---------------------------------------------------------------------------
// Validasi room & error
// ---------------------------------------------------------------------------

test('seluruh fungsi utama menolak data room tidak valid', () => {
  for (const badRoom of [null, undefined, {}, { sessions: 'bukan-array' }, []]) {
    throwsCode(() => getActiveSession(badRoom), 'INVALID_ROOM');
    throwsCode(() => startSession(badRoom), 'INVALID_ROOM');
    throwsCode(() => closeSession(badRoom, 'sesi-1'), 'INVALID_ROOM');
    throwsCode(() => appendEntry(badRoom, { a: 1 }), 'INVALID_ROOM');
    throwsCode(() => selectSessions(badRoom, 'all'), 'INVALID_ROOM');
    throwsCode(() => getSessionByCode(badRoom, 'S-01'), 'INVALID_ROOM');
  }
});

test('SessionEngineError membawa name, code, dan pesan yang dapat dibaca', () => {
  const error = new SessionEngineError('CONTOH', 'Pesan contoh.');
  assert.equal(error.name, 'SessionEngineError');
  assert.equal(error.code, 'CONTOH');
  assert.equal(error.message, 'Pesan contoh.');
  assert.ok(error instanceof Error);
});
