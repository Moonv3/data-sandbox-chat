import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STORAGE_KEY,
  StorageError,
  createInitialState,
  createStorage,
  downloadTextFile,
  normalizeFileName,
  rowsToCsv,
  sanitizeState,
  searchMessages,
  snapshotToJson,
  snapshotToMarkdown,
} from '../src/storage.js';
import { buildSessionSummary } from '../src/analyzer-viz.js';
import { parseInput } from '../src/data-processor.js';
import {
  appendEntry,
  createRoom,
  getActiveSession,
  startSession,
} from '../src/session-engine.js';
import { closeSessionWithSummary } from '../src/analyzer-viz.js';

const T0 = '2026-01-01T08:00:00.000Z';
const T1 = '2026-01-01T09:00:00.000Z';
const TASKS_CSV = ['nama,tugas,jam', 'Ani,Menulis,2', 'Budi,Review,4', 'Citra,Menulis,3'].join('\n');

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

function throwsStorage(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof StorageError, `error harus StorageError, dapat: ${error}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    return true;
  });
}

function buildTasksSnapshot(generatedAt = T1) {
  return buildSessionSummary(
    {
      sessionId: 'ses-1',
      code: 'S-01',
      entries: [{ parsed: parseInput(TASKS_CSV) }],
    },
    { generatedAt }
  );
}

// ---------------------------------------------------------------------------
// State awal & sanitasi
// ---------------------------------------------------------------------------

test('createInitialState dan sanitizeState menangani input bukan objek/rusak', () => {
  assert.deepEqual(createInitialState(), { version: 1, rooms: [], activeRoomId: null });
  assert.equal(typeof STORAGE_KEY, 'string');

  for (const bad of [null, undefined, 'teks', 42, []]) {
    const { state, warnings } = sanitizeState(bad);
    assert.deepEqual(state, createInitialState());
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].length > 0);
  }

  const noRooms = sanitizeState({ version: 1, rooms: 'bukan-array', activeRoomId: 'x' });
  assert.deepEqual(noRooms.state, createInitialState());
  assert.match(noRooms.warnings.join(' '), /Daftar room/);
});

test('sanitizeState memperbaiki/menyaring bagian state yang rusak dan mencatat peringatan', () => {
  const raw = {
    version: 2,
    rooms: [
      {
        id: 'r1',
        title: 'Tugas',
        topicType: 'tasks',
        createdAt: T0,
        nextSessionNumber: 5,
        sessions: [
          {
            sessionId: 'ses-1',
            code: 'S-01',
            roomId: 'r1',
            status: 'closed',
            startedAt: T0,
            endedAt: T1,
            entries: [{ parsed: null }],
            summarySnapshot: { ok: true },
          },
          {
            sessionId: 'ses-2',
            code: 'S-02',
            status: 'aneh',
            entries: 'rusak',
            summarySnapshot: [1, 2],
            startedAt: 123,
          },
          null,
          { sessionId: 'ses-1', code: 'S-09', status: 'closed' },
        ],
        messages: [{ id: 'm1', content: 'ok', kind: 'text', sender: 'user' }, 'rusak', 42, null],
      },
      null,
      { id: '', title: 'tanpa id' },
      { id: 'r1', title: 'duplikat' },
      { id: 'r2', title: 'Rusak sebagian', sessions: 'bukan-array', messages: 'bukan-array' },
    ],
    activeRoomId: 'r-hilang',
  };
  const rawBefore = JSON.stringify(raw);

  const { state, warnings } = sanitizeState(raw);
  const report = warnings.join('\n');

  assert.equal(JSON.stringify(raw), rawBefore, 'sanitizeState tidak boleh memutasi input');
  assert.equal(state.version, 1);
  assert.equal(state.activeRoomId, null);
  assert.deepEqual(
    state.rooms.map((room) => room.id),
    ['r1', 'r2']
  );

  const [r1, r2] = state.rooms;
  assert.equal(r1.title, 'Tugas');
  assert.equal(r1.topicType, 'tasks');
  assert.equal(r1.nextSessionNumber, 5);
  assert.equal(r1.sessions.length, 2);
  assert.deepEqual(r1.sessions[0], {
    sessionId: 'ses-1',
    code: 'S-01',
    roomId: 'r1',
    status: 'closed',
    startedAt: T0,
    endedAt: T1,
    entries: [{ parsed: null }],
    summarySnapshot: { ok: true },
  });
  assert.deepEqual(r1.sessions[1], {
    sessionId: 'ses-2',
    code: 'S-02',
    roomId: 'r1',
    status: 'closed',
    startedAt: null,
    endedAt: null,
    entries: [],
    summarySnapshot: null,
  });
  assert.deepEqual(r1.messages, [{ id: 'm1', content: 'ok', kind: 'text', sender: 'user' }]);

  assert.deepEqual(r2, {
    id: 'r2',
    title: 'Rusak sebagian',
    topicType: 'custom',
    sessions: [],
    messages: [],
    createdAt: null,
  });

  assert.match(report, /Versi data 2 tidak dikenal/);
  assert.match(report, /Room ke-2 rusak dan dilewati/);
  assert.match(report, /Room ke-3 rusak dan dilewati/);
  assert.match(report, /Room dengan id "r1" muncul lebih dari sekali; duplikat dilewati/);
  assert.match(report, /Sesi ke-3 di room "Tugas" rusak dan dilewati/);
  assert.match(report, /Sesi dengan id "ses-1" di room "Tugas" ganda; duplikat dilewati/);
  assert.match(report, /Status sesi "S-02" di room "Tugas" tidak dikenal; dianggap "closed"/);
  assert.match(report, /Daftar entri sesi "S-02" di room "Tugas" rusak; dianggap kosong/);
  assert.match(report, /Ringkasan sesi "S-02" di room "Tugas" rusak; dikosongkan/);
  assert.match(report, /Daftar sesi room "Rusak sebagian" rusak; dianggap kosong/);
  assert.match(report, /Daftar pesan room "Rusak sebagian" rusak; dianggap kosong/);
  assert.match(report, /Room aktif yang tersimpan tidak ditemukan; pilihan room direset/);
});

test('sanitizeState mempertahankan state yang sudah bersih tanpa peringatan', () => {
  const clean = {
    version: 1,
    rooms: [
      {
        id: 'r1',
        title: 'Tugas',
        topicType: 'tasks',
        createdAt: T0,
        sessions: [],
        messages: [],
      },
    ],
    activeRoomId: 'r1',
  };
  const { state, warnings } = sanitizeState(clean);
  assert.deepEqual(state, clean);
  assert.deepEqual(warnings, []);
});

// ---------------------------------------------------------------------------
// createStorage: load / save / clear
// ---------------------------------------------------------------------------

test('createStorage: backend kosong menghasilkan state awal berstatus empty', () => {
  const storage = createStorage({ backend: createMemoryBackend() });

  assert.equal(storage.key, STORAGE_KEY);
  assert.deepEqual(storage.load(), {
    state: createInitialState(),
    status: 'empty',
    warnings: [],
  });
});

test('createStorage: save lalu load mengembalikan state lengkap (room, sesi, snapshot, pesan)', () => {
  let room = createRoom({ id: 'room-1', title: 'Daftar Tugas', topicType: 'tasks', createdAt: T0 });
  room = startSession(room, { startedAt: T0 });
  room = appendEntry(room, { id: 'e1', rawText: TASKS_CSV, parsed: parseInput(TASKS_CSV) });
  const active = getActiveSession(room);
  const closed = closeSessionWithSummary(room, active.sessionId, { endedAt: T1, generatedAt: T1 });
  room = {
    ...closed.room,
    messages: [
      {
        id: 'm1',
        roomId: 'room-1',
        sessionId: active.sessionId,
        sessionCode: 'S-01',
        sender: 'system',
        kind: 'summary_viz',
        content: 'Rangkuman Sesi S-01',
        payload: closed.snapshot,
        createdAt: T1,
      },
    ],
  };
  const state = { version: 1, rooms: [room], activeRoomId: 'room-1' };

  const backend = createMemoryBackend();
  const storage = createStorage({ backend });

  assert.deepEqual(storage.save(state), { ok: true, error: null });
  assert.equal(typeof backend.dump()[STORAGE_KEY], 'string');

  const loaded = storage.load();
  assert.equal(loaded.status, 'ok');
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.state, state);
});

test('createStorage: JSON rusak atau struktur tak dikenal tidak membuat aplikasi crash', () => {
  for (const raw of ['{rusak', '[]', '42', '"teks"', 'null']) {
    const storage = createStorage({ backend: createMemoryBackend({ [STORAGE_KEY]: raw }) });
    const loaded = storage.load();
    assert.equal(loaded.status, 'corrupt', `input ${raw}`);
    assert.deepEqual(loaded.state, createInitialState());
    assert.equal(loaded.warnings.length, 1);
    assert.ok(loaded.warnings[0].length > 0);
  }

  const repairedStorage = createStorage({
    backend: createMemoryBackend({
      [STORAGE_KEY]: JSON.stringify({ version: 1, rooms: [null], activeRoomId: 'hilang' }),
    }),
  });
  const repaired = repairedStorage.load();
  assert.equal(repaired.status, 'repaired');
  assert.deepEqual(repaired.state, createInitialState());
  assert.match(repaired.warnings.join(' '), /Room ke-1 rusak/);
  assert.match(repaired.warnings.join(' '), /Room aktif/);
});

test('createStorage: backend tidak tersedia atau melempar error ditangani dengan aman', () => {
  for (const backend of [null, {}, undefined]) {
    const storage = createStorage({ backend });
    if (backend === undefined && typeof globalThis.localStorage !== 'undefined') continue;
    const loaded = storage.load();
    assert.equal(loaded.status, 'unavailable');
    assert.deepEqual(loaded.state, createInitialState());
    assert.match(loaded.warnings[0], /tidak tersedia/);
    assert.equal(storage.save({ version: 1, rooms: [], activeRoomId: null }).ok, false);
    assert.equal(storage.clear().ok, false);
  }

  const readThrows = createStorage({
    backend: {
      getItem() {
        throw new Error('diblokir browser');
      },
      setItem() {},
      removeItem() {},
    },
  });
  const blocked = readThrows.load();
  assert.equal(blocked.status, 'unavailable');
  assert.match(blocked.warnings[0], /diblokir browser/);
  assert.deepEqual(blocked.state, createInitialState());

  const writeThrows = createStorage({
    backend: {
      getItem: () => null,
      setItem() {
        throw new Error('KuotaExceededError');
      },
      removeItem() {
        throw new Error('ditolak');
      },
    },
  });
  const saveResult = writeThrows.save({ version: 1, rooms: [], activeRoomId: null });
  assert.equal(saveResult.ok, false);
  assert.match(saveResult.error, /Gagal menyimpan data ke penyimpanan lokal: KuotaExceededError/);
  const clearResult = writeThrows.clear();
  assert.equal(clearResult.ok, false);
  assert.match(clearResult.error, /Gagal menghapus data tersimpan: ditolak/);
});

test('createStorage: save memvalidasi state, clear mengosongkan, dan key kustom didukung', () => {
  const backend = createMemoryBackend();
  const storage = createStorage({ backend, key: 'aplikasi:uji' });
  assert.equal(storage.key, 'aplikasi:uji');

  for (const bad of [null, undefined, 'x', {}, { rooms: 'bukan-array' }]) {
    const result = storage.save(bad);
    assert.equal(result.ok, false);
    assert.match(result.error, /tidak valid/);
  }
  assert.deepEqual(backend.dump(), {});

  const state = { version: 1, rooms: [], activeRoomId: null };
  assert.deepEqual(storage.save(state), { ok: true, error: null });
  assert.deepEqual(Object.keys(backend.dump()), ['aplikasi:uji']);

  const otherStorage = createStorage({ backend, key: 'aplikasi:uji' });
  assert.equal(otherStorage.load().status, 'ok');
  assert.equal(createStorage({ backend }).load().status, 'empty');

  assert.deepEqual(storage.clear(), { ok: true, error: null });
  assert.equal(storage.load().status, 'empty');
  assert.deepEqual(storage.clear(), { ok: true, error: null });

  assert.equal(createStorage({ backend, key: '   ' }).key, STORAGE_KEY);
});

// ---------------------------------------------------------------------------
// searchMessages
// ---------------------------------------------------------------------------

const MESSAGES = [
  {
    id: 'm1',
    kind: 'text',
    sender: 'user',
    sessionCode: 'S-01',
    content: 'Halo, ini data tugas S-01',
    payload: null,
  },
  {
    id: 'm2',
    kind: 'summary_viz',
    sender: 'system',
    sessionCode: 'S-01',
    content: 'Rangkuman sesi selesai',
    payload: { title: 'Rangkuman Sesi S-01', charts: [{ title: 'Distribusi jam' }] },
  },
  {
    id: 'm3',
    kind: 'issue_report',
    sender: 'system',
    sessionCode: 'S-02',
    content: 'Ditemukan 2 masalah data',
    payload: { total: 2 },
  },
  {
    id: 'm4',
    kind: 'search',
    sender: 'user',
    sessionCode: null,
    content: 'Cari: tugas',
    payload: { query: 'tugas' },
  },
];

function ids(results) {
  return results.map((result) => result.message.id);
}

test('searchMessages mencari di konten dan payload tanpa peka huruf besar/kecil', () => {
  const tugas = searchMessages(MESSAGES, 'tugas');
  assert.deepEqual(ids(tugas), ['m1', 'm4']);
  assert.deepEqual(tugas[0].matchedIn, ['content']);
  assert.deepEqual(tugas[1].matchedIn, ['content', 'payload']);
  assert.equal(tugas[0].message, MESSAGES[0]);

  assert.deepEqual(ids(searchMessages(MESSAGES, 'TUGAS')), ['m1', 'm4']);

  const payloadOnly = searchMessages(MESSAGES, 'Distribusi');
  assert.deepEqual(ids(payloadOnly), ['m2']);
  assert.deepEqual(payloadOnly[0].matchedIn, ['payload']);
  assert.deepEqual(searchMessages(MESSAGES, 'Distribusi', { includePayload: false }), []);

  const session = searchMessages(MESSAGES, 'S-01');
  assert.deepEqual(ids(session), ['m1', 'm2']);
  assert.deepEqual(session[0].matchedIn, ['content']);
  assert.deepEqual(session[1].matchedIn, ['payload']);
});

test('searchMessages mendukung caseSensitive, filter, dan kombinasi filter', () => {
  assert.deepEqual(searchMessages(MESSAGES, 'Halo', { caseSensitive: true }).length, 1);
  assert.deepEqual(searchMessages(MESSAGES, 'halo', { caseSensitive: true }), []);
  assert.deepEqual(ids(searchMessages(MESSAGES, 'Tugas', { caseSensitive: true })), []);

  const summaryOnly = searchMessages(MESSAGES, '', { kinds: ['summary_viz'] });
  assert.deepEqual(ids(summaryOnly), ['m2']);
  assert.deepEqual(summaryOnly[0].matchedIn, []);

  assert.deepEqual(ids(searchMessages(MESSAGES, '', { sender: 'user' })), ['m1', 'm4']);
  assert.deepEqual(ids(searchMessages(MESSAGES, '', { sessionCode: 's-01' })), ['m1', 'm2']);
  assert.deepEqual(ids(searchMessages(MESSAGES, '', { sessionCode: null })), ['m4']);
  assert.deepEqual(
    ids(searchMessages(MESSAGES, '', { kinds: ['text', 'search'], sessionCode: 'S-01' })),
    ['m1']
  );
  assert.deepEqual(
    ids(searchMessages(MESSAGES, 'masalah', { kinds: ['issue_report'] })),
    ['m3']
  );
  assert.deepEqual(searchMessages(MESSAGES, 'masalah', { kinds: ['summary_viz'] }), []);
});

test('searchMessages: query kosong tanpa filter, entri non-objek, dan input tidak valid', () => {
  assert.deepEqual(searchMessages(MESSAGES, '   '), []);
  assert.deepEqual(searchMessages(MESSAGES), []);
  assert.deepEqual(searchMessages(MESSAGES, '', { kinds: [] }), []);

  const withJunk = [null, 'teks', 42, { id: 'mx', kind: 'text', sender: 'user', content: 'Cari ABC', payload: undefined }];
  assert.deepEqual(ids(searchMessages(withJunk, 'abc')), ['mx']);
  assert.deepEqual(ids(searchMessages(withJunk, '', { sender: 'user' })), ['mx']);

  throwsStorage(() => searchMessages('bukan-array', 'a'), 'INVALID_DATA');
  throwsStorage(() => searchMessages(MESSAGES, 42), 'INVALID_QUERY');
  throwsStorage(() => searchMessages(MESSAGES, 'a', { kinds: 'summary_viz' }), 'INVALID_QUERY');
});

// ---------------------------------------------------------------------------
// rowsToCsv
// ---------------------------------------------------------------------------

test('rowsToCsv mengekspor baris hasil parse dengan kutip yang benar dan dapat dibaca ulang', () => {
  const raw = [
    'nama,catatan,nilai',
    '"Ani, S.Pd","Kata ""ok""",2',
    'Budi,"Baris 1\nBaris 2",3',
  ].join('\n');
  const parsed = parseInput(raw, { format: 'csv' });
  const csv = rowsToCsv(parsed.rows, parsed.columns);

  assert.equal(
    csv,
    ['nama,catatan,nilai', '"Ani, S.Pd","Kata ""ok""",2', 'Budi,"Baris 1\nBaris 2",3'].join('\n')
  );

  const roundTrip = parseInput(csv, { format: 'csv' });
  assert.deepEqual(roundTrip.columns, parsed.columns);
  assert.deepEqual(
    roundTrip.rows.map((row) => row.values),
    parsed.rows.map((row) => row.values)
  );
  assert.deepEqual(roundTrip.issues, []);
});

test('rowsToCsv menerima objek/array biasa, nilai kosong, objek bersarang, dan delimiter kustom', () => {
  assert.equal(
    rowsToCsv([{ a: 1, b: 'x,y' }, { a: null, b: 'z' }], ['a', 'b']),
    'a,b\n1,"x,y"\n,z'
  );
  assert.equal(rowsToCsv([[1, 'a;b']], ['x', 'y'], { delimiter: ';' }), 'x;y\n1;"a;b"');
  assert.equal(rowsToCsv([{ meta: { a: 1 } }], ['meta']), 'meta\n"{""a"":1}"');
  assert.equal(rowsToCsv([{ 'nama, lengkap': 1 }], ['nama, lengkap']), '"nama, lengkap"\n1');
  assert.equal(rowsToCsv([{ a: 1 }], ['nama, lengkap']), '"nama, lengkap"\n');
  assert.equal(rowsToCsv([{ a: 1 }], ['a', 'b']), 'a,b\n1,');
  assert.equal(rowsToCsv([], ['a', 'b']), 'a,b');
  assert.equal(rowsToCsv([null, undefined, 'teks', [7, 8]], ['a', 'b']), 'a,b\n,\n,\n,\n7,8');
});

test('rowsToCsv menolak argumen ekspor yang tidak valid', () => {
  throwsStorage(() => rowsToCsv('bukan-array', ['a']), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], 'a'), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], []), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], ['a', 2]), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], ['a'], { delimiter: ';;' }), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], ['a'], { delimiter: '"' }), 'INVALID_EXPORT');
  throwsStorage(() => rowsToCsv([], ['a'], { delimiter: '\n' }), 'INVALID_EXPORT');
});

// ---------------------------------------------------------------------------
// snapshotToJson & snapshotToMarkdown
// ---------------------------------------------------------------------------

test('snapshotToJson menghasilkan JSON pretty-printed yang identik saat di-parse ulang', () => {
  const snapshot = buildTasksSnapshot();
  const json = snapshotToJson(snapshot);

  assert.deepEqual(JSON.parse(json), snapshot);
  assert.ok(json.includes('\n  "kind": "session_summary"'));

  throwsStorage(() => snapshotToJson(null), 'INVALID_EXPORT');
  throwsStorage(() => snapshotToJson('{}'), 'INVALID_EXPORT');
});

test('snapshotToMarkdown menyusun laporan lengkap untuk data bersih', () => {
  const snapshot = buildTasksSnapshot();
  const md = snapshotToMarkdown(snapshot);

  assert.match(md, /^# Rangkuman Sesi S-01\n/);
  assert.ok(md.includes(`- Kode sesi: S-01`));
  assert.ok(md.includes(`- Dibuat: ${T1}`));
  assert.ok(md.includes('- Data: 1 entri, 3 baris, 3 kolom'));
  assert.ok(md.includes('- Kelengkapan: 100% (9 dari 9 sel terisi)'));

  assert.ok(md.includes('## Interpretasi'));
  assert.ok(md.includes(snapshot.review.interpretation));

  assert.ok(md.includes('## Ringkasan Kolom'));
  assert.ok(md.includes('| Kolom | Tipe | Terisi | Kosong | Statistik |'));
  assert.ok(md.includes('| jam | numerik | 3 | 0 | rata-rata 3, median 3, rentang 2–4 |'));
  assert.ok(md.includes('| tugas | teks | 3 | 0 | 2 nilai unik; tersering "Menulis" (2 kali) |'));
  assert.ok(md.includes('| nama | teks | 3 | 0 | 3 nilai unik; tersering "Ani" (1 kali) |'));

  assert.ok(md.includes('## Visualisasi'));
  assert.ok(md.includes('### Kelengkapan data'));
  assert.ok(md.includes('- Terisi: 9 sel'));
  assert.ok(md.includes('- Kosong: 0 sel'));
  assert.ok(md.includes('### Nilai tersering "tugas"'));
  assert.ok(md.includes('- Menulis: 2 baris'));
  assert.ok(md.includes('- Review: 1 baris'));
  assert.ok(md.includes('### Distribusi "jam"'));
  assert.ok(md.includes('- 2–2,67: 1 baris'));

  assert.ok(md.includes('## Masalah Data'));
  assert.ok(md.includes('Tidak ditemukan masalah data.'));
});

test('snapshotToMarkdown melaporkan masalah data, kolom kosong, dan meng-escape karakter pipa', () => {
  const dirty = buildSessionSummary(
    {
      sessionId: 'ses-1',
      code: 'S-01',
      entries: [{ parsed: parseInput('tugas,jam\nMenulis,2\n,abc\nReview,') }],
    },
    { generatedAt: T1 }
  );
  const md = snapshotToMarkdown(dirty);

  assert.ok(md.includes('- Kelengkapan: 67% (4 dari 6 sel terisi)'));
  assert.ok(md.includes('## Masalah Data'));
  assert.ok(md.includes('3 masalah data ditemukan.'));
  assert.ok(md.includes('- empty_field: 2'));
  assert.ok(md.includes('- invalid_number: 1'));
  assert.ok(md.includes('| jam | numerik | 2 | 1 | rata-rata 2, median 2, rentang 2–2 |'));
  assert.ok(md.includes('| tugas | teks | 2 | 1 | 2 nilai unik; tersering "Menulis" (1 kali) |'));

  const withPipe = buildSessionSummary(
    {
      sessionId: 'ses-2',
      code: 'S-02',
      entries: [{ parsed: parseInput('"a|b",c\nx,2', { format: 'csv', delimiter: ',' }) }],
    },
    { generatedAt: T1 }
  );
  const pipeMd = snapshotToMarkdown(withPipe);
  assert.ok(pipeMd.includes('| a\\|b | teks | 1 | 0 | 1 nilai unik; tersering "x" (1 kali) |'));

  const noCharts = snapshotToMarkdown(
    buildSessionSummary({ sessionId: 's', code: 'S-03', entries: [] }, { generatedAt: T1 })
  );
  assert.ok(noCharts.includes('Tidak ada diagram untuk data ini.'));
});

test('snapshotToMarkdown menolak snapshot yang tidak valid', () => {
  for (const bad of [null, undefined, 'teks', {}, { review: null, charts: [] }, { review: {}, charts: 'x' }]) {
    throwsStorage(() => snapshotToMarkdown(bad), 'INVALID_EXPORT');
  }
});

// ---------------------------------------------------------------------------
// normalizeFileName & downloadTextFile
// ---------------------------------------------------------------------------

test('normalizeFileName membersihkan karakter tidak aman dan memakai fallback', () => {
  assert.equal(normalizeFileName('laporan:sesi/01.md'), 'laporan-sesi-01.md');
  assert.equal(normalizeFileName('  ringkasan S-01.md  '), 'ringkasan S-01.md');
  assert.equal(normalizeFileName('...'), 'unduhan.txt');
  assert.equal(normalizeFileName('   '), 'unduhan.txt');
  assert.equal(normalizeFileName(null), 'unduhan.txt');
  assert.equal(normalizeFileName('data?.csv', 'cadangan.csv'), 'data-.csv');
  assert.equal(normalizeFileName('', 'cadangan.csv'), 'cadangan.csv');
});

function createFakeDocument() {
  const elements = [];
  const appended = [];
  const doc = {
    createElement(tagName) {
      const element = {
        tagName,
        style: {},
        clickCount: 0,
        appended: false,
        removed: false,
        click() {
          this.clickCount += 1;
        },
        remove() {
          this.removed = true;
        },
      };
      elements.push(element);
      return element;
    },
    body: {
      appendChild(element) {
        element.appended = true;
        appended.push(element);
        return element;
      },
      removeChild(element) {
        element.removed = true;
        return element;
      },
    },
  };
  return { doc, elements, appended };
}

function createFakeUrl() {
  const state = { created: null, revoked: null };
  return {
    state,
    api: {
      createObjectURL(blob) {
        state.created = blob;
        return 'blob:uji-1';
      },
      revokeObjectURL(url) {
        state.revoked = url;
      },
    },
  };
}

test('downloadTextFile membuat anchor sementara, memicu klik, lalu membersihkan URL', () => {
  const fakeDoc = createFakeDocument();
  const fakeUrl = createFakeUrl();

  const result = downloadTextFile('laporan:sesi/01.md', '# Halo', {
    mimeType: 'text/markdown;charset=utf-8',
    document: fakeDoc.doc,
    urlApi: fakeUrl.api,
  });

  assert.deepEqual(result, {
    fileName: 'laporan-sesi-01.md',
    mimeType: 'text/markdown;charset=utf-8',
    size: 6,
  });

  assert.equal(fakeDoc.elements.length, 1);
  const anchor = fakeDoc.elements[0];
  assert.equal(anchor.tagName, 'a');
  assert.equal(anchor.href, 'blob:uji-1');
  assert.equal(anchor.download, 'laporan-sesi-01.md');
  assert.equal(anchor.style.display, 'none');
  assert.equal(anchor.appended, true);
  assert.equal(anchor.clickCount, 1);
  assert.equal(anchor.removed, true);
  assert.equal(fakeUrl.state.revoked, 'blob:uji-1');

  assert.equal(fakeUrl.state.created.type, 'text/markdown;charset=utf-8');
  assert.equal(fakeUrl.state.created.size, 6);
});

test('downloadTextFile memakai MIME bawaan dan blobFactory yang dapat di-inject', () => {
  const fakeDoc = createFakeDocument();
  const fakeUrl = createFakeUrl();
  const blobCalls = [];

  const result = downloadTextFile('data.csv', 'a,b\n1,2', {
    document: fakeDoc.doc,
    urlApi: fakeUrl.api,
    blobFactory(content, mimeType) {
      blobCalls.push({ content, mimeType });
      return { size: 99, type: mimeType };
    },
  });

  assert.equal(result.mimeType, 'text/plain;charset=utf-8');
  assert.equal(result.size, 99);
  assert.deepEqual(blobCalls, [{ content: 'a,b\n1,2', mimeType: 'text/plain;charset=utf-8' }]);
  assert.equal(fakeUrl.state.created.size, 99);
});

test('downloadTextFile menolak konten non-teks dan lingkungan tanpa DOM/URL', () => {
  throwsStorage(() => downloadTextFile('a.txt', 123), 'INVALID_EXPORT');

  const fakeDoc = createFakeDocument();
  const fakeUrl = createFakeUrl();

  throwsStorage(
    () => downloadTextFile('a.txt', 'isi', { document: null, urlApi: fakeUrl.api }),
    'DOWNLOAD_UNAVAILABLE'
  );
  throwsStorage(
    () => downloadTextFile('a.txt', 'isi', { document: {}, urlApi: fakeUrl.api }),
    'DOWNLOAD_UNAVAILABLE'
  );
  throwsStorage(
    () => downloadTextFile('a.txt', 'isi', { document: fakeDoc.doc, urlApi: {} }),
    'DOWNLOAD_UNAVAILABLE'
  );
  throwsStorage(
    () => downloadTextFile('a.txt', 'isi', { document: fakeDoc.doc, urlApi: null }),
    'DOWNLOAD_UNAVAILABLE'
  );

  // Kegagalan saat klik tidak boleh meninggalkan anchor atau URL objek.
  const fakeDoc2 = createFakeDocument();
  const fakeUrl2 = createFakeUrl();
  const originalCreate = fakeDoc2.doc.createElement;
  fakeDoc2.doc.createElement = (tagName) => {
    const element = originalCreate(tagName);
    element.click = () => {
      throw new Error('klik diblokir');
    };
    return element;
  };
  assert.throws(
    () => downloadTextFile('a.txt', 'isi', { document: fakeDoc2.doc, urlApi: fakeUrl2.api }),
    /klik diblokir/
  );
  assert.equal(fakeDoc2.elements[0].removed, true);
  assert.equal(fakeUrl2.state.revoked, 'blob:uji-1');
});

test('StorageError membawa name, code, dan pesan', () => {
  const error = new StorageError('CONTOH', 'Pesan contoh.');
  assert.equal(error.name, 'StorageError');
  assert.equal(error.code, 'CONTOH');
  assert.equal(error.message, 'Pesan contoh.');
  assert.ok(error instanceof Error);
});
