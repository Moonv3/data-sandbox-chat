/**
 * session-engine.js — Manajemen room, sesi berkode unik, dan seleksi sesi/rentang.
 *
 * Modul ini murni: tidak menyentuh DOM maupun localStorage, dan tidak memutasi
 * objek room yang diberikan. Setiap fungsi mengembalikan objek room baru.
 *
 * Fase 1 — lihat SPEC.md §2.1–2.2 dan §3 untuk aturan bisnisnya.
 *
 * Catatan bookkeeping: room menyimpan `nextSessionNumber` (opsional pada data
 * lama) agar kode sesi tidak pernah dipakai ulang walau sesi dihapus.
 */

const CODE_PATTERN = /^S-?(\d+)$/;
const RANGE_SEPARATOR = '..';

/** Error terstruktur dari session engine; `code` stabil untuk dipakai UI/tes. */
export class SessionEngineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionEngineError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new SessionEngineError(code, message);
}

function makeId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}-${uuid}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatCode(number) {
  return `S-${String(number).padStart(2, '0')}`;
}

/** Mengembalikan nomor sesi dari kode, atau null bila kode tidak dikenali. */
function codeNumber(code) {
  if (typeof code !== 'string') return null;
  const match = code.trim().toUpperCase().match(CODE_PATTERN);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number >= 1 ? number : null;
}

function parseSessionCode(input) {
  if (typeof input !== 'string') {
    fail('INVALID_SESSION_CODE', 'Kode sesi harus berupa teks, contoh: "S-01".');
  }
  const number = codeNumber(input);
  if (number === null) {
    fail('INVALID_SESSION_CODE', `Kode sesi "${input}" tidak valid. Gunakan format "S-01".`);
  }
  return { code: formatCode(number), number };
}

function assertRoom(room) {
  if (!room || typeof room !== 'object' || Array.isArray(room) || !Array.isArray(room.sessions)) {
    fail('INVALID_ROOM', 'Data room tidak valid: objek room dengan daftar "sessions" diperlukan.');
  }
}

function isClosed(session) {
  return session?.status === 'closed';
}

function byCodeNumber(a, b) {
  const left = codeNumber(a?.code) ?? Number.MAX_SAFE_INTEGER;
  const right = codeNumber(b?.code) ?? Number.MAX_SAFE_INTEGER;
  return left - right;
}

/**
 * Menormalkan kode sesi ke bentuk baku: trim, huruf besar, nomor minimal 2 digit.
 * Contoh: " s-1 " -> "S-01", "S-100" -> "S-100".
 */
export function normalizeSessionCode(input) {
  return parseSessionCode(input).code;
}

/**
 * Mengurai rentang kode sesi, mis. "S-01..S-03" atau "s-1..S-3".
 * Melempar INVALID_RANGE bila format salah atau urutan terbalik.
 */
export function parseSessionRange(input) {
  if (typeof input !== 'string') {
    fail('INVALID_RANGE', 'Rentang sesi harus berupa teks, contoh: "S-01..S-03".');
  }
  const parts = input.split(RANGE_SEPARATOR);
  if (parts.length !== 2 || codeNumber(parts[0]) === null || codeNumber(parts[1]) === null) {
    fail('INVALID_RANGE', 'Format rentang sesi harus "S-01..S-03".');
  }
  const from = parseSessionCode(parts[0]);
  const to = parseSessionCode(parts[1]);
  if (from.number > to.number) {
    fail(
      'INVALID_RANGE',
      `Rentang sesi terbalik: ${from.code}..${to.code}. Tulis kode awal lebih kecil atau sama dengan kode akhir.`
    );
  }
  return { from: from.code, to: to.code, fromNumber: from.number, toNumber: to.number };
}

/**
 * Membuat room baru sesuai model ChatRoom (SPEC.md §2.1).
 * @param {{ id?: string, title: string, topicType?: string, createdAt?: string }} input
 */
export function createRoom({ id, title, topicType = 'custom', createdAt = new Date().toISOString() } = {}) {
  if (typeof title !== 'string' || title.trim() === '') {
    fail('INVALID_TITLE', 'Nama room wajib diisi.');
  }
  if (typeof topicType !== 'string' || topicType.trim() === '') {
    fail('INVALID_TOPIC_TYPE', 'Jenis topik room wajib diisi.');
  }
  if (id !== undefined && (typeof id !== 'string' || id.trim() === '')) {
    fail('INVALID_ROOM_ID', 'ID room tidak valid.');
  }
  return {
    id: id !== undefined ? id.trim() : makeId('room'),
    title: title.trim(),
    topicType: topicType.trim(),
    sessions: [],
    messages: [],
    createdAt,
    nextSessionNumber: 1,
  };
}

/** Mengembalikan sesi yang sedang aktif di room, atau null bila tidak ada. */
export function getActiveSession(room) {
  assertRoom(room);
  return room.sessions.find((session) => session?.status === 'active') ?? null;
}

/** Mencari sesi berdasarkan kode (dinormalkan lebih dulu); null bila tidak ada. */
export function getSessionByCode(room, code) {
  assertRoom(room);
  const { code: normalized } = parseSessionCode(code);
  return room.sessions.find((session) => session?.code === normalized) ?? null;
}

/**
 * Memulai sesi baru di room dengan kode unik berurutan (S-01, S-02, ...).
 * Menolak bila masih ada sesi aktif.
 * @param {object} room
 * @param {{ startedAt?: string }} [options]
 * @returns {object} room baru dengan sesi aktif ditambahkan
 */
export function startSession(room, { startedAt = new Date().toISOString() } = {}) {
  assertRoom(room);
  const active = room.sessions.find((session) => session?.status === 'active');
  if (active) {
    fail(
      'SESSION_ACTIVE',
      `Sesi ${active.code} masih aktif. Akhiri sesi tersebut sebelum memulai sesi baru.`
    );
  }

  const highestExisting = room.sessions.reduce((max, session) => {
    const number = codeNumber(session?.code);
    return number !== null && number > max ? number : max;
  }, 0);
  const storedNext = Number.isSafeInteger(room.nextSessionNumber) ? room.nextSessionNumber : 1;
  const nextNumber = Math.max(storedNext, highestExisting + 1, 1);

  const session = {
    sessionId: makeId('ses'),
    code: formatCode(nextNumber),
    roomId: room.id,
    status: 'active',
    startedAt,
    endedAt: null,
    entries: [],
    summarySnapshot: null,
  };

  return {
    ...room,
    nextSessionNumber: nextNumber + 1,
    sessions: [...room.sessions, session],
  };
}

/**
 * Menutup sesi aktif dan menyimpan ringkasan (bila ada) sebagai summarySnapshot.
 * @param {object} room
 * @param {string} sessionId
 * @param {object | null} [summarySnapshot]
 * @param {{ endedAt?: string }} [options]
 * @returns {object} room baru dengan sesi berstatus "closed"
 */
export function closeSession(room, sessionId, summarySnapshot = null, { endedAt = new Date().toISOString() } = {}) {
  assertRoom(room);
  const index = room.sessions.findIndex((session) => session?.sessionId === sessionId);
  if (index === -1) {
    fail('SESSION_NOT_FOUND', 'Sesi yang ingin diakhiri tidak ditemukan di room ini.');
  }
  const session = room.sessions[index];
  if (session.status !== 'active') {
    fail('SESSION_NOT_ACTIVE', `Sesi ${session.code} sudah ditutup sebelumnya.`);
  }
  if (summarySnapshot !== null && (typeof summarySnapshot !== 'object' || Array.isArray(summarySnapshot))) {
    fail('INVALID_SNAPSHOT', 'Ringkasan sesi (summarySnapshot) harus berupa objek atau null.');
  }

  const closed = { ...session, status: 'closed', endedAt, summarySnapshot };
  return {
    ...room,
    sessions: room.sessions.map((item, i) => (i === index ? closed : item)),
  };
}

/**
 * Mencatat satu entri data ke sesi aktif. Tidak mengubah entri menjadi bentuk lain
 * (validasi/pembersihan data adalah tanggung jawab data-processor di Fase 2).
 * @param {object} room
 * @param {unknown} entry
 * @returns {object} room baru dengan entri ditambahkan ke sesi aktif
 */
export function appendEntry(room, entry) {
  assertRoom(room);
  if (entry === undefined) {
    fail('INVALID_ENTRY', 'Data yang dicatat tidak boleh kosong (undefined).');
  }
  const index = room.sessions.findIndex((session) => session?.status === 'active');
  if (index === -1) {
    fail('NO_ACTIVE_SESSION', 'Tidak ada sesi aktif. Mulai sesi terlebih dahulu sebelum menambahkan data.');
  }
  const session = room.sessions[index];
  const updated = { ...session, entries: [...(session.entries ?? []), entry] };
  return {
    ...room,
    sessions: room.sessions.map((item, i) => (i === index ? updated : item)),
  };
}

function selectSingle(room, rawCode) {
  const { code } = parseSessionCode(rawCode);
  const session = room.sessions.find((item) => item?.code === code);
  if (!session) {
    fail('SESSION_NOT_FOUND', `Sesi dengan kode ${code} tidak ditemukan di room "${room.title ?? room.id}".`);
  }
  if (session.status !== 'closed') {
    fail('SESSION_NOT_CLOSED', `Sesi ${code} masih aktif. Akhiri sesi terlebih dahulu sebelum diolah.`);
  }
  return session;
}

function selectRange(room, range) {
  const selected = room.sessions
    .filter((session) => {
      const number = codeNumber(session?.code);
      return number !== null && number >= range.fromNumber && number <= range.toNumber && isClosed(session);
    })
    .sort(byCodeNumber);
  if (selected.length === 0) {
    fail('NO_SESSIONS_SELECTED', `Tidak ada sesi tertutup pada rentang ${range.from}..${range.to}.`);
  }
  return selected;
}

/**
 * Memilih sesi tertutup untuk dianalisis/diolah.
 *
 * Bentuk selector yang diterima:
 * - "all" | { mode: "all" }                     -> semua sesi tertutup
 * - "S-02" | { mode: "single", code: "S-02" }   -> satu sesi tertutup
 * - "S-01..S-03"                                -> rentang kode sesi
 * - { mode: "range", from: "S-01", to: "S-03" } -> rentang kode sesi
 *
 * Sesi yang masih aktif tidak pernah ikut terpilih: pada mode single hal ini
 * menghasilkan error SESSION_NOT_CLOSED, sedangkan pada mode all/range sesi
 * aktif dilewati. Hasil selalu terurut naik menurut nomor kode sesi.
 * Melempar NO_SESSIONS_SELECTED bila tidak ada sesi tertutup yang cocok.
 *
 * @param {object} room
 * @param {string | { mode: string, code?: string, from?: string, to?: string }} selector
 * @returns {object[]} daftar sesi terpilih (referensi dari room, tanpa mutasi)
 */
export function selectSessions(room, selector) {
  assertRoom(room);

  if (selector === 'all' || (selector && typeof selector === 'object' && selector.mode === 'all')) {
    const closed = room.sessions.filter(isClosed).sort(byCodeNumber);
    if (closed.length === 0) {
      fail('NO_SESSIONS_SELECTED', 'Belum ada sesi tertutup di room ini. Akhiri sesi terlebih dahulu.');
    }
    return closed;
  }

  if (typeof selector === 'string') {
    if (selector.includes(RANGE_SEPARATOR)) {
      return selectRange(room, parseSessionRange(selector));
    }
    return [selectSingle(room, selector)];
  }

  if (selector && typeof selector === 'object') {
    if (selector.mode === 'single') {
      return [selectSingle(room, selector.code)];
    }
    if (selector.mode === 'range') {
      if (typeof selector.from !== 'string' || typeof selector.to !== 'string') {
        fail('INVALID_RANGE', 'Rentang sesi memerlukan "from" dan "to", contoh: { mode: "range", from: "S-01", to: "S-03" }.');
      }
      const from = parseSessionCode(selector.from);
      const to = parseSessionCode(selector.to);
      if (from.number > to.number) {
        fail(
          'INVALID_RANGE',
          `Rentang sesi terbalik: ${from.code}..${to.code}. Tulis kode awal lebih kecil atau sama dengan kode akhir.`
        );
      }
      return selectRange(room, { from: from.code, to: to.code, fromNumber: from.number, toNumber: to.number });
    }
  }

  fail(
    'INVALID_SELECTOR',
    'Pemilih sesi tidak dikenal. Gunakan "all", kode sesi seperti "S-01", rentang "S-01..S-03", atau objek { mode }.'
  );
}
