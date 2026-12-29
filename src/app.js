/**
 * app.js — Aplikasi desktop Chat-Based Data Processing Sandbox.
 *
 * Berkas ini terdiri dari dua lapis:
 * 1. Lapis murni (diekspor): command pengubah state aplikasi + helper pencarian.
 *    Tidak menyentuh DOM sehingga dapat diuji dengan `node:test`.
 * 2. Lapis DOM (di bagian bawah, hanya aktif bila `document` tersedia):
 *    render timeline chat, sidebar room/sesi, modal detail, dialog, EasyTouch,
 *    pencarian riwayat/data, ekspor & unduh, serta persistensi localStorage.
 *
 * Fase 4 — lihat SPEC.md §3.1–3.7.
 */

import {
  DataProcessorError,
  formatIssueReport,
  getActionOptions,
  getCleanRows,
  parseInput,
  searchRows,
  summarizeIssues,
} from './data-processor.js';
import {
  appendEntry,
  createRoom,
  getActiveSession,
  startSession,
  SessionEngineError,
} from './session-engine.js';
import {
  AnalyzerError,
  buildRoomSummary,
  buildSessionSummary,
  closeSessionWithSummary,
  formatNumberId,
  renderChartSvg,
} from './analyzer-viz.js';
import {
  StorageError,
  createStorage,
  downloadTextFile,
  rowsToCsv,
  searchMessages,
  snapshotToJson,
  snapshotToMarkdown,
} from './storage.js';

export const TOPIC_OPTIONS = [
  { value: 'tasks', label: 'Daftar Tugas' },
  { value: 'calories', label: 'Kalori Harian' },
  { value: 'completed_todo', label: 'To-Do Selesai' },
  { value: 'custom', label: 'Lainnya (kustom)' },
];

export const SAMPLE_DATA = [
  'nama,tugas,jam',
  'Ani,Menulis,2',
  'Budi,Review,4',
  'Citra,Menulis,3',
  'Dina,Review,5',
].join('\n');

/** Error tingkat aplikasi/UI dengan `code` stabil. */
export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

const KNOWN_ERROR_NAMES = new Set([
  'AppError',
  'DataProcessorError',
  'SessionEngineError',
  'AnalyzerError',
  'StorageError',
]);

/** Mengubah error apa pun menjadi pesan berbahasa Indonesia yang layak tampil. */
export function describeError(error) {
  if (error && KNOWN_ERROR_NAMES.has(error.name) && typeof error.message === 'string') {
    return error.message;
  }
  if (error instanceof Error && typeof error.message === 'string' && error.message !== '') {
    return `Terjadi kesalahan: ${error.message}`;
  }
  return 'Terjadi kesalahan yang tidak diketahui.';
}

/** Format timestamp ISO menjadi tanggal-jam Indonesia; nilai tidak valid -> "-". */
export function formatDateTime(iso) {
  if (typeof iso !== 'string' || iso === '') return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch {
    return iso;
  }
}

export function formatClock(iso) {
  if (typeof iso !== 'string' || iso === '') return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return iso;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}-${uuid}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function replaceRoom(state, room) {
  return { ...state, rooms: state.rooms.map((item) => (item.id === room.id ? room : item)) };
}

/** Room yang sedang aktif dipilih, atau melempar NO_ROOM. */
export function requireActiveRoom(state) {
  const room = Array.isArray(state?.rooms)
    ? state.rooms.find((item) => item.id === state.activeRoomId)
    : null;
  if (!room) {
    throw new AppError('NO_ROOM', 'Belum ada room aktif. Buat atau pilih room terlebih dahulu.');
  }
  return room;
}

/** Mencari entri data (beserta sesinya) berdasarkan id di dalam room. */
export function findEntry(room, entryId) {
  if (!room || !Array.isArray(room.sessions)) return null;
  for (const session of room.sessions) {
    for (const entry of session.entries ?? []) {
      if (entry && entry.id === entryId) return { session, entry };
    }
  }
  return null;
}

/** Mencari pesan di dalam room berdasarkan id. */
export function findMessage(room, messageId) {
  return (room?.messages ?? []).find((message) => message?.id === messageId) ?? null;
}

/** Sesi tertutup dengan urutan paling akhir (kode tertinggi). */
export function latestClosedSession(room) {
  const closed = (room?.sessions ?? []).filter((session) => session?.status === 'closed');
  return closed.length > 0 ? closed[closed.length - 1] : null;
}

function patchEntryInRoom(room, entryId, patch) {
  let touched = false;
  const sessions = room.sessions.map((session) => {
    if (!Array.isArray(session.entries) || !session.entries.some((entry) => entry?.id === entryId)) {
      return session;
    }
    touched = true;
    return {
      ...session,
      entries: session.entries.map((entry) => {
        if (entry?.id !== entryId) return entry;
        const value = typeof patch === 'function' ? patch(entry) : patch;
        return { ...entry, ...value };
      }),
    };
  });
  return touched ? { ...room, sessions } : room;
}

function withMessages(room, ...messages) {
  return { ...room, messages: [...room.messages, ...messages] };
}

/**
 * Membuat objek ChatMessage sesuai SPEC.md §2.3.
 */
export function buildChatMessage({
  roomId,
  session = null,
  sender = 'system',
  kind,
  content,
  payload = null,
  createdAt = nowIso(),
}) {
  return {
    id: makeId('msg'),
    roomId,
    sessionId: session?.sessionId ?? null,
    sessionCode: session?.code ?? null,
    sender,
    kind,
    content,
    payload,
    createdAt,
  };
}

// ---------------------------------------------------------------------------
// Command room
// ---------------------------------------------------------------------------

/** Membuat room baru dan menjadikannya room aktif. Error engine diteruskan. */
export function createRoomInState(
  state,
  { title, topicType = 'custom', createdAt = nowIso(), makeActive = true } = {}
) {
  const room = createRoom({ title, topicType, createdAt });
  return {
    state: {
      ...state,
      rooms: [...state.rooms, room],
      activeRoomId: makeActive ? room.id : state.activeRoomId ?? room.id,
    },
    room,
  };
}

/** Memilih room aktif; error ROOM_NOT_FOUND bila tidak ada. */
export function selectRoomInState(state, roomId) {
  if (!state.rooms.some((room) => room.id === roomId)) {
    throw new AppError('ROOM_NOT_FOUND', 'Room yang dipilih tidak ditemukan.');
  }
  return { ...state, activeRoomId: roomId };
}

/**
 * Menghapus room beserta sesi & pesannya. Bila room aktif terhapus, room
 * pertama yang tersisa menjadi aktif (atau null bila tidak ada).
 */
export function deleteRoomInState(state, roomId) {
  const rooms = state.rooms.filter((room) => room.id !== roomId);
  if (rooms.length === state.rooms.length) {
    throw new AppError('ROOM_NOT_FOUND', 'Room yang ingin dihapus tidak ditemukan.');
  }
  let activeRoomId = state.activeRoomId;
  if (activeRoomId === roomId) activeRoomId = rooms[0]?.id ?? null;
  return { ...state, rooms, activeRoomId };
}

// ---------------------------------------------------------------------------
// Command sesi
// ---------------------------------------------------------------------------

/**
 * Memulai sesi baru di room aktif dan menambahkan pesan sistem pemberitahuan.
 * Error SESSION_ACTIVE dari session-engine diteruskan apa adanya.
 */
export function startSessionInState(state, { at = nowIso() } = {}) {
  const room = requireActiveRoom(state);
  const started = startSession(room, { startedAt: at });
  const session = getActiveSession(started);
  const message = buildChatMessage({
    roomId: room.id,
    session,
    sender: 'system',
    kind: 'text',
    content: `Sesi ${session.code} dimulai. Data yang dikirim akan dikumpulkan di sesi ini.`,
    payload: { event: 'session_started', sessionId: session.sessionId, sessionCode: session.code },
    createdAt: at,
  });
  const nextRoom = withMessages(started, message);
  return { state: replaceRoom(state, nextRoom), room: nextRoom, session, message };
}

function requireActiveSession(room) {
  const session = getActiveSession(room);
  if (!session) {
    throw new AppError('NO_ACTIVE_SESSION', 'Tidak ada sesi aktif di room ini. Mulai sesi terlebih dahulu.');
  }
  return session;
}

function createSessionStartedMessage(room, session, at) {
  return buildChatMessage({
    roomId: room.id,
    session,
    sender: 'system',
    kind: 'text',
    content: `Sesi ${session.code} dimulai. Data yang dikirim akan dikumpulkan di sesi ini.`,
    payload: { event: 'session_started', sessionId: session.sessionId, sessionCode: session.code },
    createdAt: at,
  });
}

function buildReviewForEntry(room, session, entry, { at, mode }) {
  const parsed = entry.parsed;
  const validRows = mode === 'valid_only' ? getCleanRows(parsed) : parsed.rows;
  const parsedForReview =
    mode === 'valid_only'
      ? { ...parsed, rows: validRows, totalRows: validRows.length, issues: [] }
      : parsed;
  const tempSession = {
    sessionId: session.sessionId,
    code: session.code,
    entries: [{ parsed: parsedForReview }],
  };
  const base = buildSessionSummary(tempSession, { generatedAt: at });
  const sourceLabel =
    entry.source === 'file' && entry.fileName ? entry.fileName : 'data teks';
  const snapshot = {
    ...base,
    kind: 'entry_review',
    scope: 'entry',
    label: sourceLabel,
    title:
      mode === 'valid_only'
        ? `Review Data Baris Valid — ${session.code}`
        : `Review Data — ${session.code}`,
    entryId: entry.id,
    mode,
    sourceLabel,
    processedRowCount: parsedForReview.rows.length,
    originalRowCount: parsed.totalRows ?? parsed.rows.length,
    originalIssueCount: parsed.issues.length,
  };

  const prefix =
    mode === 'valid_only'
      ? `Review data (hanya ${snapshot.processedRowCount} dari ${snapshot.originalRowCount} baris valid diproses; data asli tidak diubah): `
      : `Review data${entry.source === 'file' && entry.fileName ? ` "${entry.fileName}"` : ''}: `;

  const message = buildChatMessage({
    roomId: room.id,
    session,
    sender: 'system',
    kind: 'review',
    content: `${prefix}${snapshot.review.interpretation}`,
    payload: snapshot,
    createdAt: at,
  });
  return { message, snapshot };
}

/**
 * Menutup sesi aktif sekaligus membuat snapshot rangkuman + diagram, lalu
 * menambahkan pesan `summary_viz` ke chat.
 */
export function closeActiveSessionInState(state, { at = nowIso() } = {}) {
  const room = requireActiveRoom(state);
  const active = getActiveSession(room);
  if (!active) {
    throw new AppError('NO_ACTIVE_SESSION', 'Tidak ada sesi aktif untuk diakhiri.');
  }
  const { room: closedRoom, snapshot } = closeSessionWithSummary(room, active.sessionId, {
    endedAt: at,
    generatedAt: at,
  });
  const message = buildChatMessage({
    roomId: room.id,
    session: active,
    sender: 'system',
    kind: 'summary_viz',
    content: `Sesi ${active.code} diakhiri. ${snapshot.review.interpretation}`,
    payload: { ...snapshot, trigger: 'session_close' },
    createdAt: at,
  });
  const nextRoom = withMessages(closedRoom, message);
  const closedSession = nextRoom.sessions.find((item) => item.sessionId === active.sessionId);
  return {
    state: replaceRoom(state, nextRoom),
    room: nextRoom,
    session: closedSession,
    snapshot,
    message,
  };
}

/**
 * Membuat rangkuman + visualisasi lintas sesi / rentang sesi / satu sesi
 * tertutup, lalu menambahkannya sebagai pesan `summary_viz`.
 */
export function buildRoomVizInState(state, { selector = 'all', at = nowIso() } = {}) {
  const room = requireActiveRoom(state);
  const snapshot = buildRoomSummary(room, selector, { generatedAt: at });
  const single = snapshot.scope === 'single' || snapshot.scope === 'session';
  const targetSession = single
    ? room.sessions.find((session) => session.code === snapshot.sessionCodes[0]) ?? null
    : null;
  const message = buildChatMessage({
    roomId: room.id,
    session: targetSession,
    sender: 'system',
    kind: 'summary_viz',
    content: `${snapshot.title}: ${snapshot.review.interpretation}`,
    payload: { ...snapshot, trigger: 'room_viz' },
    createdAt: at,
  });
  const nextRoom = withMessages(room, message);
  return { state: replaceRoom(state, nextRoom), room: nextRoom, snapshot, message };
}

/**
 * Aksi "Review & Interpretasi": merangkum sesi aktif; bila tidak ada sesi
 * aktif, memakai sesi tertutup terakhir. Bila `selector` diberikan, memakai
 * aturan `buildRoomSummary` (hanya sesi tertutup).
 */
export function reviewScopeInState(state, { selector, at = nowIso() } = {}) {
  const room = requireActiveRoom(state);
  let snapshot;
  let targetSession = null;

  if (selector !== undefined) {
    snapshot = buildRoomSummary(room, selector, { generatedAt: at });
    if (snapshot.scope === 'single' || snapshot.scope === 'session') {
      targetSession = room.sessions.find((session) => session.code === snapshot.sessionCodes[0]) ?? null;
    }
  } else {
    targetSession = getActiveSession(room) ?? latestClosedSession(room);
    if (!targetSession) {
      throw new AppError(
        'NO_SESSIONS',
        'Belum ada sesi di room ini. Mulai sesi dan kirim data terlebih dahulu.'
      );
    }
    snapshot = buildSessionSummary(targetSession, { generatedAt: at });
  }

  const scopeLabel = targetSession ? `Sesi ${targetSession.code}` : snapshot.title;
  const message = buildChatMessage({
    roomId: room.id,
    session: targetSession,
    sender: 'system',
    kind: 'review',
    content: `Review & interpretasi ${scopeLabel}: ${snapshot.review.interpretation}`,
    payload: { ...snapshot, trigger: selector !== undefined ? 'room_review' : 'session_review' },
    createdAt: at,
  });
  const nextRoom = withMessages(room, message);
  return { state: replaceRoom(state, nextRoom), room: nextRoom, snapshot, message };
}

// ---------------------------------------------------------------------------
// Input data & aksi "Beritahu Dulu"
// ---------------------------------------------------------------------------

function resolveIssueReports(room, entryId, action, at) {
  return {
    ...room,
    messages: room.messages.map((message) => {
      if (
        message?.kind !== 'issue_report' ||
        message.payload?.entryId !== entryId ||
        message.payload?.resolved
      ) {
        return message;
      }
      return {
        ...message,
        payload: { ...message.payload, resolved: true, action, resolvedAt: at },
      };
    }),
  };
}

/**
 * Menyerap data teks atau isi file ke sesi aktif (atau memulai sesi baru
 * otomatis bila belum ada). Data bersih langsung menghasilkan pesan `review`;
 * data bermasalah TIDAK diproses otomatis: sistem mengirim `issue_report`
 * beserta opsi tindakan ("beritahu dulu").
 *
 * @param {object} state
 * @param {{ text: string, fileName?: string|null, source?: 'text'|'file', format?: 'auto'|'csv'|'json'|'lines', at?: string }} input
 */
export function ingestData(
  state,
  { text, fileName = null, source = 'text', format = 'auto', at = nowIso() } = {}
) {
  const activeRoom = requireActiveRoom(state);
  const safeSource = source === 'file' ? 'file' : 'text';
  const safeFileName =
    typeof fileName === 'string' && fileName.trim() !== '' ? fileName.trim() : null;

  // Validasi & parsing lebih dulu: bila gagal, state tidak berubah sama sekali.
  const parsed = parseInput(text, { format, fileName: safeFileName ?? '' });

  let room = activeRoom;
  let session = getActiveSession(room);
  let autoStarted = false;
  const messages = [];

  if (!session) {
    room = startSession(room, { startedAt: at });
    session = getActiveSession(room);
    autoStarted = true;
  }

  const summary = summarizeIssues(parsed.issues, parsed.totalRows);
  const rowCount = parsed.totalRows ?? parsed.rows.length;
  const columns = [...parsed.columns];
  const entryId = makeId('entry');
  const entry = {
    id: entryId,
    createdAt: at,
    source: safeSource,
    fileName: safeFileName,
    rawText: text,
    parsed,
    status: 'pending',
    processMode: null,
    processingMessageId: null,
    issueMessageId: null,
  };

  const label =
    safeSource === 'file' ? `File "${safeFileName ?? 'tanpa-nama'}" diterima` : 'Data teks diterima';
  const issueClause =
    summary.total > 0
      ? `${summary.total} masalah data ditemukan`
      : 'tanpa masalah data';
  const dataMessage = buildChatMessage({
    roomId: room.id,
    session,
    sender: 'user',
    kind: safeSource === 'file' ? 'file' : 'text',
    content: `${label} (format ${parsed.format.toUpperCase()}): ${rowCount} baris, ${columns.length} kolom, ${issueClause}.`,
    payload: {
      entryId,
      source: safeSource,
      fileName: safeFileName,
      format: parsed.format,
      rowCount,
      columnCount: columns.length,
      columns,
      issueCount: summary.total,
      previewRows: parsed.rows.slice(0, 5).map((row) => ({ ...row.values })),
    },
    createdAt: at,
  });

  // Entri asli langsung dicatat apa adanya; data tidak dibersihkan.
  room = appendEntry(room, entry);

  if (autoStarted) {
    const startedMessage = createSessionStartedMessage(room, session, at);
    room = withMessages(room, startedMessage);
    messages.push(startedMessage);
  }

  room = withMessages(room, dataMessage);
  messages.push(dataMessage);

  if (summary.total > 0) {
    const options = getActionOptions(parsed);
    const reportMessage = buildChatMessage({
      roomId: room.id,
      session,
      sender: 'system',
      kind: 'issue_report',
      content: formatIssueReport(parsed),
      payload: {
        entryId,
        summary,
        issues: parsed.issues,
        options,
        resolved: false,
        action: null,
        resolvedAt: null,
      },
      createdAt: at,
    });
    room = withMessages(room, reportMessage);
    room = patchEntryInRoom(room, entryId, { issueMessageId: reportMessage.id });
    messages.push(reportMessage);

    const { session: currentSession, entry: storedEntry } = findEntry(room, entryId);
    return {
      state: replaceRoom(state, room),
      room,
      session: currentSession,
      entry: storedEntry,
      parsed,
      dataMessage,
      reportMessage,
      reviewMessage: null,
      messages,
      autoStarted,
    };
  }

  // Data bersih: langsung diolah menjadi review + visualisasi.
  const { message: reviewMessage, snapshot } = buildReviewForEntry(room, session, entry, {
    at,
    mode: 'all',
  });
  room = withMessages(room, reviewMessage);
  room = patchEntryInRoom(room, entryId, {
    status: 'processed',
    processMode: 'all',
    processingMessageId: reviewMessage.id,
    actionAt: at,
  });
  messages.push(reviewMessage);

  const { session: currentSession, entry: storedEntry } = findEntry(room, entryId);
  return {
    state: replaceRoom(state, room),
    room,
    session: currentSession,
    entry: storedEntry,
    parsed,
    dataMessage,
    reportMessage: null,
    reviewMessage,
    snapshot,
    messages,
    autoStarted,
  };
}

/**
 * Menindaklanjuti laporan masalah data: "process" (bila ditawarkan),
 * "process_valid_only", atau "cancel". Aksi "review_issues" hanya membuka
 * tampilan rincian di UI sehingga tidak ditangani di sini.
 */
export function applyEntryAction(state, { entryId, action, at = nowIso() } = {}) {
  const room = requireActiveRoom(state);
  const found = findEntry(room, entryId);
  if (!found) {
    throw new AppError('ENTRY_NOT_FOUND', 'Data yang ingin ditindaklanjuti tidak ditemukan di room ini.');
  }
  const { session, entry } = found;
  if (!entry.parsed) {
    throw new AppError('INVALID_ACTION', 'Data ini tidak memiliki hasil parsing yang dapat diproses.');
  }
  if (entry.status !== 'pending') {
    throw new AppError(
      'INVALID_ACTION',
      'Data ini sudah ditindaklanjuti sebelumnya. Data asli tetap tersimpan dan tidak diubah.'
    );
  }

  const options = getActionOptions(entry.parsed);
  const actionable = options.filter((option) => option.id !== 'review_issues').map((option) => option.id);
  if (typeof action !== 'string' || !actionable.includes(action)) {
    throw new AppError(
      'INVALID_ACTION',
      `Aksi "${String(action)}" tidak tersedia untuk data ini. Pilihan yang tersedia: ${actionable.join(', ') || 'tidak ada'}.`
    );
  }

  let nextRoom = resolveIssueReports(room, entryId, action, at);

  if (action === 'cancel') {
    const noticeMessage = buildChatMessage({
      roomId: room.id,
      session,
      sender: 'system',
      kind: 'text',
      content: `Pemrosesan data dibatalkan. Data asli tetap tersimpan di sesi ${session.code} dan tidak diubah.`,
      payload: { event: 'processing_canceled', entryId },
      createdAt: at,
    });
    nextRoom = withMessages(nextRoom, noticeMessage);
    nextRoom = patchEntryInRoom(nextRoom, entryId, {
      status: 'canceled',
      processMode: null,
      actionAt: at,
    });
    return {
      state: replaceRoom(state, nextRoom),
      room: nextRoom,
      entry: findEntry(nextRoom, entryId).entry,
      reviewMessage: null,
      noticeMessage,
    };
  }

  const mode = action === 'process' ? 'all' : 'valid_only';
  const { message: reviewMessage, snapshot } = buildReviewForEntry(nextRoom, session, entry, {
    at,
    mode,
  });
  nextRoom = withMessages(nextRoom, reviewMessage);
  nextRoom = patchEntryInRoom(nextRoom, entryId, {
    status: 'processed',
    processMode: mode,
    processingMessageId: reviewMessage.id,
    actionAt: at,
  });
  return {
    state: replaceRoom(state, nextRoom),
    room: nextRoom,
    entry: findEntry(nextRoom, entryId).entry,
    reviewMessage,
    snapshot,
    noticeMessage: null,
  };
}

// ---------------------------------------------------------------------------
// Pencarian data di seluruh sesi room
// ---------------------------------------------------------------------------

/**
 * Mencari baris data di seluruh entri (semua sesi) dalam satu room.
 *
 * @param {object} room
 * @param {string} query
 * @param {{ caseSensitive?: boolean }} [options]
 * @returns {Array<{ roomId: string, sessionId: string, sessionCode: string, entryId: string, fileName: string|null, source: string, row: object, rowIndex: number, matchedFields: string[] }>}
 */
export function searchRoomData(room, query, { caseSensitive = false } = {}) {
  if (!isPlainObject(room) || !Array.isArray(room.sessions)) {
    throw new AppError('NO_ROOM', 'Room untuk pencarian data tidak valid.');
  }
  if (typeof query !== 'string') {
    throw new DataProcessorError('INVALID_QUERY', 'Kata kunci pencarian data harus berupa teks.');
  }
  if (query.trim() === '') return [];

  const results = [];
  for (const session of room.sessions) {
    for (const entry of session.entries ?? []) {
      const parsed = entry?.parsed;
      if (!parsed || !Array.isArray(parsed.rows)) continue;
      const rows = searchRows(parsed.rows, query, { caseSensitive });
      for (const match of rows) {
        results.push({
          roomId: room.id,
          sessionId: session.sessionId,
          sessionCode: session.code,
          entryId: entry.id,
          fileName: entry.fileName ?? null,
          source: entry.source ?? 'text',
          row: match.row,
          rowIndex: match.rowIndex,
          matchedFields: match.matchedFields,
        });
      }
    }
  }
  return results;
}

/**
 * Ringkasan status pemrosesan entri untuk ditampilkan di kartu data.
 * @returns {'processed'|'pending'|'canceled'|'unknown'}
 */
export function entryStatusOf(room, entryId) {
  const found = findEntry(room, entryId);
  if (!found) return 'unknown';
  return found.entry.status ?? 'unknown';
}

/**
 * Mencari snapshot review terakhir untuk sebuah entri data (bila sudah diproses).
 */
export function findEntryReviewSnapshot(room, entryId) {
  const messages = room?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.kind === 'review' && message.payload?.entryId === entryId) {
      return message.payload;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// State awal & persistensi
// ---------------------------------------------------------------------------

/** Membuat state aplikasi awal: memuat localStorage, lalu menyemai room contoh bila kosong. */
export function bootstrapState(storage, { now = nowIso() } = {}) {
  const loaded = storage.load();
  let state = loaded.state;
  let seededRoom = null;
  if (state.rooms.length === 0) {
    const created = createRoomInState(state, {
      title: 'Daftar Tugas',
      topicType: 'tasks',
      createdAt: now,
    });
    state = created.state;
    seededRoom = created.room;
    storage.save(state);
  }
  return { state, seededRoom, loaded };
}

// ===========================================================================
// LAPIS DOM — hanya aktif di browser (lihat boot di bagian paling bawah)
// ===========================================================================

const KIND_LABELS = {
  text: 'Teks',
  file: 'File',
  review: 'Review',
  search: 'Pencarian',
  summary_viz: 'Rangkuman + Visualisasi',
  issue_report: 'Laporan Masalah',
};

const STATUS_LABELS = {
  processed: 'Diproses',
  pending: 'Menunggu tindakan',
  canceled: 'Dibatalkan',
  unknown: 'Tidak diketahui',
};

const SCOPE_LABELS = {
  session: 'Satu sesi',
  single: 'Satu sesi',
  range: 'Rentang sesi',
  all: 'Semua sesi tertutup',
  sessions: 'Lintas sesi',
  entry: 'Review data',
};

const ISSUE_TYPE_LABELS = {
  empty_field: 'Sel kosong',
  invalid_number: 'Bukan angka valid',
  malformed_row: 'Baris rusak',
  unparsed_format: 'Format tidak terbaca',
};

const ACTION_LABELS = {
  process: 'Proses data',
  process_valid_only: 'Proses baris valid',
  cancel: 'Batalkan',
  review_issues: 'Tinjau laporan masalah',
};

const TOPIC_LABELS = Object.fromEntries(TOPIC_OPTIONS.map((option) => [option.value, option.label]));

const ui = {
  storage: null,
  state: null,
  els: {},
  pendingFile: null,
  detail: null,
  dialog: null,
  search: null,
  easytouchOpen: false,
  lastSaveError: null,
};

function activeRoom() {
  return ui.state?.rooms.find((room) => room.id === ui.state.activeRoomId) ?? null;
}

/** Membuat elemen DOM. `html` hanya dipakai untuk SVG tepercaya hasil renderChartSvg. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'attrs') {
      for (const [name, attrValue] of Object.entries(value)) {
        if (attrValue === null || attrValue === undefined || attrValue === false) continue;
        node.setAttribute(name, attrValue === true ? '' : String(attrValue));
      }
    } else node[key] = value;
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function fragment(...children) {
  const frag = document.createDocumentFragment();
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    frag.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return frag;
}

function formatCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function truncateText(text, maxLength = 160) {
  const value = String(text ?? '');
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isSnapshotPayload(payload) {
  return isPlainObject(payload) && isPlainObject(payload.review) && Array.isArray(payload.charts);
}

function renderChartCard(spec, { width = 340, height = 190, detail = false } = {}) {
  const card = el('div', { class: detail ? 'chart-card chart-card--detail' : 'chart-card' });
  try {
    card.innerHTML = renderChartSvg(spec, { width, height });
  } catch {
    card.append(el('div', { class: 'chart-fallback', text: 'Diagram tidak dapat ditampilkan.' }));
  }
  return card;
}

function showToast(message, type = 'info') {
  const container = ui.els.toastContainer;
  if (!container) return;
  const toast = el('div', { class: `toast toast--${type}`, attrs: { role: 'status' } });
  const close = el('button', { class: 'toast-close', type: 'button', text: '✕', attrs: { 'aria-label': 'Tutup notifikasi' } });
  close.addEventListener('click', () => toast.remove());
  toast.append(el('div', { class: 'toast-text', text: message }), close);
  container.append(toast);
  const timeout = type === 'error' ? 7500 : 4800;
  window.setTimeout(() => toast.remove(), timeout);
}

function showStorageBanner(warnings) {
  const banner = ui.els.storageBanner;
  banner.replaceChildren();
  const close = el('button', { class: 'banner-close', type: 'button', text: '✕', attrs: { 'aria-label': 'Tutup peringatan penyimpanan' } });
  close.addEventListener('click', () => {
    banner.hidden = true;
  });
  banner.append(
    el('strong', { text: 'Penyimpanan lokal:' }),
    el('span', { class: 'banner-text', text: warnings.join(' ') }),
    close
  );
  banner.hidden = false;
}

function saveState() {
  const result = ui.storage.save(ui.state);
  if (!result.ok) {
    if (ui.lastSaveError !== result.error) {
      ui.lastSaveError = result.error;
      showToast(result.error, 'error');
    }
    return false;
  }
  ui.lastSaveError = null;
  return true;
}

/**
 * Menyimpan state baru, menyimpan ke localStorage, merender ulang UI, dan
 * (opsional) menggulir chat ke bawah serta menampilkan toast.
 */
function commit(nextState, { scroll = false, toastMessage = null, toastType = 'success' } = {}) {
  ui.state = nextState;
  saveState();
  renderAll();
  if (scroll) scrollToBottom();
  if (toastMessage) showToast(toastMessage, toastType);
}

function scrollToBottom() {
  const list = ui.els.messageList;
  if (!list) return;
  list.scrollTop = list.scrollHeight;
}

// ---------------------------------------------------------------------------
// Render: header, sidebar, composer, EasyTouch
// ---------------------------------------------------------------------------

function renderHeader() {
  const room = activeRoom();
  const hasRoom = Boolean(room);
  ui.els.openSearchBtn.disabled = !hasRoom;
  ui.els.quickReviewBtn.disabled = !hasRoom;
  ui.els.quickVizBtn.disabled = !hasRoom;

  if (!room) {
    ui.els.roomTitle.textContent = 'Data Sandbox';
    ui.els.roomTopic.textContent = 'Ruang Kerja';
    ui.els.roomSubtitle.textContent = 'Buat room di sidebar untuk mulai mengolah data.';
    document.title = 'Data Sandbox — Chat-Based Data Processing';
    return;
  }

  const sessions = room.sessions ?? [];
  const active = sessions.find((session) => session.status === 'active') ?? null;
  const closedCount = sessions.filter((session) => session.status === 'closed').length;
  ui.els.roomTitle.textContent = room.title;
  ui.els.roomTopic.textContent = TOPIC_LABELS[room.topicType] ?? room.topicType ?? 'Topik';
  ui.els.roomSubtitle.textContent =
    `${sessions.length} sesi · ${closedCount} selesai · ` +
    (active ? `sesi aktif ${active.code}` : 'tidak ada sesi aktif');
  document.title = `${room.title} — Data Sandbox`;
}

function renderSidebar() {
  const { state, els } = ui;
  const room = activeRoom();

  // Daftar room
  els.roomList.replaceChildren();
  if (state.rooms.length === 0) {
    els.roomList.append(el('li', { class: 'side-empty', text: 'Belum ada room. Klik "+ Room" untuk membuat.' }));
  }
  for (const item of state.rooms) {
    const isActive = item.id === state.activeRoomId;
    const sessions = item.sessions ?? [];
    const select = el(
      'button',
      {
        class: 'room-select',
        type: 'button',
        dataset: { selectRoom: item.id },
        attrs: { 'aria-current': isActive ? 'true' : false, title: item.title },
      },
      el('span', { class: 'room-dot', attrs: { 'aria-hidden': 'true' } }),
      el(
        'span',
        { class: 'room-info' },
        el('span', { class: 'room-name', text: item.title }),
        el('span', {
          class: 'room-meta',
          text: `${sessions.length} sesi · ${TOPIC_LABELS[item.topicType] ?? item.topicType ?? 'Topik'}`,
        })
      )
    );
    const remove = el('button', {
      class: 'room-delete',
      type: 'button',
      text: '🗑',
      dataset: { deleteRoom: item.id },
      attrs: { 'aria-label': `Hapus room ${item.title}`, title: 'Hapus room' },
    });
    els.roomList.append(
      el('li', { class: `room-item${isActive ? ' is-active' : ''}` }, select, remove)
    );
  }

  // Kartu sesi aktif
  els.activeSessionCard.replaceChildren();
  if (!room) {
    els.activeSessionCard.append(
      el(
        'div',
        { class: 'session-idle' },
        el('strong', { text: 'Belum ada room aktif' }),
        'Pilih atau buat room terlebih dahulu.'
      )
    );
  } else {
    const active = (room.sessions ?? []).find((session) => session.status === 'active') ?? null;
    if (active) {
      els.activeSessionCard.append(
        el(
          'div',
          { class: 'session-live' },
          el('span', { class: 'session-pulse', attrs: { 'aria-hidden': 'true' } }),
          el('span', { class: 'session-live-code', text: active.code }),
          el('span', { class: 'session-live-status', text: 'AKTIF' })
        ),
        el('p', {
          class: 'session-live-meta',
          text: `Mulai ${formatClock(active.startedAt)} · ${active.entries?.length ?? 0} entri data terkumpul`,
        })
      );
    } else {
      els.activeSessionCard.append(
        el(
          'div',
          { class: 'session-idle' },
          el('strong', { text: 'Tidak ada sesi aktif' }),
          'Mulai sesi baru, atau langsung kirim data — sesi dibuat otomatis.'
        )
      );
    }
  }

  const sessions = room?.sessions ?? [];
  const hasActive = sessions.some((session) => session.status === 'active');
  els.sessionCount.textContent = `${sessions.length} sesi`;
  els.startSessionBtn.disabled = !room || hasActive;
  els.endSessionBtn.disabled = !room || !hasActive;
  els.sessionList.replaceChildren();

  if (!room) {
    els.sessionList.append(el('li', { class: 'side-empty', text: 'Daftar sesi akan muncul di sini.' }));
  } else if (sessions.length === 0) {
    els.sessionList.append(el('li', { class: 'side-empty', text: 'Belum ada sesi di room ini.' }));
  } else {
    for (const session of sessions) {
      const isActive = session.status === 'active';
      const entryCount = session.entries?.length ?? 0;
      const meta = isActive
        ? `mulai ${formatClock(session.startedAt)} · ${entryCount} entri`
        : `selesai ${formatClock(session.endedAt)} · ${entryCount} entri`;
      const children = [
        el(
          'span',
          { class: 'session-row-top' },
          el('span', { class: 'session-code', text: session.code }),
          el('span', {
            class: `session-tag ${isActive ? 'session-tag--active' : 'session-tag--closed'}`,
            text: isActive ? 'Aktif' : 'Selesai',
          })
        ),
        el('span', { class: 'session-row-meta', text: meta }),
      ];
      if (isActive) {
        els.sessionList.append(
          el('li', { class: 'session-row is-active' }, ...children)
        );
      } else {
        const hasSnapshot = isPlainObject(session.summarySnapshot);
        const button = el(
          'button',
          {
            class: `session-row${hasSnapshot ? ' is-clickable' : ''}`,
            type: 'button',
            dataset: hasSnapshot ? { sessionSummary: session.sessionId } : {},
            attrs: {
              title: hasSnapshot ? 'Buka rangkuman sesi' : 'Sesi ditutup tanpa ringkasan',
              'aria-label': `Sesi ${session.code}, selesai, ${entryCount} entri${hasSnapshot ? ', buka rangkuman' : ''}`,
            },
          },
          ...children
        );
        if (!hasSnapshot) button.disabled = true;
        els.sessionList.append(el('li', {}, button));
      }
    }
  }
}

function renderFileChip() {
  const chip = ui.els.fileChip;
  chip.replaceChildren();
  if (!ui.pendingFile) {
    chip.hidden = true;
    return;
  }
  const { name, size } = ui.pendingFile;
  chip.hidden = false;
  chip.append(
    el('span', { class: 'file-chip-name', text: name, title: name }),
    el('span', { class: 'file-chip-size', text: formatBytes(size) }),
    el('button', {
      class: 'file-chip-remove',
      type: 'button',
      text: '✕',
      dataset: { removeFile: 'true' },
      attrs: { 'aria-label': `Batalkan file ${name}` },
    })
  );
}

function updateComposer() {
  const room = activeRoom();
  const enabled = Boolean(room);
  ui.els.messageInput.disabled = !enabled;
  ui.els.sendBtn.disabled = !enabled;
  ui.els.fileInput.disabled = !enabled;
  const filePick = document.querySelector('.file-pick');
  if (filePick) {
    filePick.classList.toggle('is-disabled', !enabled);
    filePick.setAttribute('aria-disabled', String(!enabled));
  }
  ui.els.messageInput.placeholder = enabled
    ? 'Tempel data di sini, misalnya:\nnama,tugas,jam\nAni,Menulis,2'
    : 'Buat room terlebih dahulu untuk mulai mengirim data…';
  renderFileChip();
}

function updateEasyTouch() {
  const room = activeRoom();
  const active = room?.sessions?.find((session) => session.status === 'active') ?? null;
  const toggle = ui.els.easytouchToggle;
  toggle.disabled = !room;
  if (!room && ui.easytouchOpen) setEasyTouchOpen(false);
  ui.els.etSessionLabel.textContent = active ? 'Akhiri Sesi' : 'Mulai Sesi';
  ui.els.etSessionHint.textContent = active
    ? `Tutup ${active.code} & buat rangkuman otomatis`
    : 'Buka sesi baru di room ini';
  ui.els.etSessionIcon.textContent = active ? '■' : '▶';
}

// ---------------------------------------------------------------------------
// Render: timeline pesan
// ---------------------------------------------------------------------------

function buildMiniTable(columns, rows) {
  const table = el('table', { class: 'mini-table' });
  const thead = el('thead', {}, el('tr', {}, columns.map((column) => el('th', { text: column, attrs: { scope: 'col' } }))));
  const tbody = el(
    'tbody',
    {},
    rows.map((row) =>
      el(
        'tr',
        {},
        columns.map((column) => {
          const value = isPlainObject(row) ? row[column] : Array.isArray(row) ? row[columns.indexOf(column)] : '';
          return el('td', { text: truncateText(formatCell(value), 80), title: formatCell(value) });
        })
      )
    )
  );
  table.append(thead, tbody);
  return table;
}

function buildDataExtras(room, payload, kind) {
  const nodes = [];
  const status = entryStatusOf(room, payload.entryId);
  const chips = el('div', { class: 'chip-row' });
  if (typeof payload.format === 'string') {
    chips.append(el('span', { class: 'chip chip--accent', text: payload.format.toUpperCase() }));
  }
  if (Number.isFinite(payload.rowCount)) chips.append(el('span', { class: 'chip', text: `${payload.rowCount} baris` }));
  if (Number.isFinite(payload.columnCount)) chips.append(el('span', { class: 'chip', text: `${payload.columnCount} kolom` }));
  if (payload.issueCount > 0) {
    chips.append(el('span', { class: 'chip chip--warn', text: `${payload.issueCount} masalah data` }));
  }
  if (status === 'processed') chips.append(el('span', { class: 'chip chip--ok', text: '✓ Diproses' }));
  else if (status === 'pending') chips.append(el('span', { class: 'chip chip--warn', text: 'Menunggu tindakan' }));
  else if (status === 'canceled') chips.append(el('span', { class: 'chip chip--muted', text: 'Dibatalkan' }));
  nodes.push(chips);

  const columns = Array.isArray(payload.columns) ? payload.columns : [];
  const previewRows = Array.isArray(payload.previewRows) ? payload.previewRows : [];
  if (columns.length > 0) {
    const wrap = el('div', { class: 'mini-table-wrap' });
    wrap.append(buildMiniTable(columns, previewRows));
    const total = Number.isFinite(payload.rowCount) ? payload.rowCount : previewRows.length;
    if (total > previewRows.length) {
      wrap.append(
        el('div', {
          class: 'mini-table-caption',
          text: `Menampilkan ${previewRows.length} dari ${total} baris — buka detail untuk tabel lengkap.`,
        })
      );
    } else if (previewRows.length === 0) {
      wrap.append(el('div', { class: 'mini-table-caption', text: 'Tidak ada baris data yang dapat ditampilkan.' }));
    }
    nodes.push(wrap);
  }

  const actions = el('div', { class: 'message-actions' });
  if (payload.entryId) {
    actions.append(
      el('button', {
        class: 'btn btn-small btn-secondary',
        type: 'button',
        text: 'Lihat detail',
        dataset: { openEntry: payload.entryId, entryTab: 'table' },
      })
    );
    if (status === 'pending') {
      actions.append(
        el('button', {
          class: 'btn btn-small btn-secondary',
          type: 'button',
          text: 'Tinjau laporan',
          dataset: { entryAction: 'review_issues', entryId: payload.entryId },
        })
      );
    }
  }
  if (kind === 'file' && payload.fileName) {
    actions.append(el('span', { class: 'action-note', text: `Sumber: file ${payload.fileName}` }));
  }
  if (actions.childNodes.length > 0) nodes.push(actions);
  return nodes;
}

function buildIssueExtras(payload) {
  const nodes = [];
  const summary = isPlainObject(payload.summary) ? payload.summary : null;
  if (summary && isPlainObject(summary.byType)) {
    const chips = el('div', { class: 'chip-row' });
    for (const [type, count] of Object.entries(summary.byType)) {
      if (count > 0) {
        chips.append(
          el('span', { class: 'chip chip--warn', text: `${ISSUE_TYPE_LABELS[type] ?? type}: ${count}` })
        );
      }
    }
    if (chips.childNodes.length > 0) nodes.push(chips);
  }

  if (payload.resolved) {
    nodes.push(
      el('div', {
        class: 'resolved-note',
        text: `✓ Tindakan: ${ACTION_LABELS[payload.action] ?? payload.action ?? '-'} · ${formatDateTime(payload.resolvedAt)}`,
      })
    );
  } else if (Array.isArray(payload.options) && payload.options.length > 0 && payload.entryId) {
    const actions = el('div', { class: 'message-actions' });
    for (const option of payload.options) {
      const variant =
        option.id === 'process' || option.id === 'process_valid_only'
          ? 'btn-primary'
          : option.id === 'cancel'
            ? 'btn-ghost'
            : 'btn-secondary';
      actions.append(
        el('button', {
          class: `btn btn-small ${variant}`,
          type: 'button',
          text: option.label,
          dataset: { entryAction: option.id, entryId: payload.entryId },
        })
      );
    }
    actions.append(el('span', { class: 'action-note', text: 'Data asli tidak diubah.' }));
    nodes.push(actions);
  }

  if (payload.entryId && payload.resolved) {
    const actions = el('div', { class: 'message-actions' });
    actions.append(
      el('button', {
        class: 'btn btn-small btn-secondary',
        type: 'button',
        text: 'Lihat detail',
        dataset: { openEntry: payload.entryId, entryTab: 'issues' },
      })
    );
    nodes.push(actions);
  }
  return nodes;
}

function buildSnapshotExtras(message, snapshot) {
  const nodes = [];
  const review = snapshot.review;
  const chips = el('div', { class: 'chip-row' });
  chips.append(el('span', { class: 'chip chip--accent', text: `${review.rowCount} baris` }));
  chips.append(el('span', { class: 'chip', text: `${review.columnCount} kolom` }));
  chips.append(
    el('span', {
      class: 'chip chip--ok',
      text: `Kelengkapan ${Math.round((review.completeness ?? 0) * 100)}%`,
    })
  );
  const issueTotal = review.issues?.total ?? 0;
  if (issueTotal > 0) chips.append(el('span', { class: 'chip chip--warn', text: `${issueTotal} masalah data` }));
  if (snapshot.mode === 'valid_only') {
    chips.append(
      el('span', {
        class: 'chip chip--accent',
        text: `Baris valid: ${snapshot.processedRowCount}/${snapshot.originalRowCount}`,
      })
    );
  }
  nodes.push(chips);

  if (snapshot.charts.length > 0) {
    const grid = el('div', { class: 'chart-grid' });
    for (const chart of snapshot.charts.slice(0, 4)) {
      grid.append(renderChartCard(chart, { width: 340, height: 190 }));
    }
    nodes.push(grid);
  }

  const actions = el('div', { class: 'message-actions' });
  actions.append(
    el('button', {
      class: 'btn btn-small btn-primary',
      type: 'button',
      text: 'Buka detail',
      dataset: { openMessage: message.id },
    })
  );
  actions.append(
    el('span', {
      class: 'action-note',
      text: snapshot.charts.length > 4 ? `${snapshot.charts.length} diagram tersedia di detail.` : 'Tabel, statistik, dan diagram diperbesar di detail.',
    })
  );
  nodes.push(actions);
  return nodes;
}

function buildMessageElement(message, room) {
  const sender = message.sender === 'user' ? 'user' : 'system';
  const kind = typeof message.kind === 'string' ? message.kind : 'text';
  const payload = isPlainObject(message.payload) ? message.payload : null;
  const content = typeof message.content === 'string' ? message.content : '';

  const meta = el(
    'div',
    { class: 'message-meta' },
    el('span', { class: 'message-sender', text: sender === 'user' ? 'Anda' : 'Sistem' }),
    el('span', { class: 'badge badge--kind', text: KIND_LABELS[kind] ?? kind }),
    typeof message.sessionCode === 'string'
      ? el('span', { class: 'badge badge--accent', text: message.sessionCode })
      : null,
    el('span', {
      class: 'message-time',
      text: formatClock(message.createdAt),
      title: formatDateTime(message.createdAt),
    })
  );

  const bubble = el('div', { class: 'bubble' }, el('p', { class: 'message-content', text: content }));

  let extras = [];
  if (payload) {
    if ((kind === 'text' || kind === 'file') && typeof payload.entryId === 'string') {
      extras = buildDataExtras(room, payload, kind);
    } else if (kind === 'issue_report') {
      extras = buildIssueExtras(payload);
    } else if ((kind === 'review' || kind === 'summary_viz') && isSnapshotPayload(payload)) {
      extras = buildSnapshotExtras(message, payload);
    }
  }
  if (extras.length > 0) bubble.append(el('div', { class: 'bubble-extras' }, ...extras));

  const classes = ['message', `message--${sender}`, `message--${kind}`];
  return el(
    'article',
    {
      class: classes.join(' '),
      id: `msg-${message.id}`,
      dataset: { messageId: message.id },
      attrs: { 'aria-label': `Pesan ${KIND_LABELS[kind] ?? kind} dari ${sender === 'user' ? 'Anda' : 'Sistem'}` },
    },
    meta,
    bubble
  );
}

function renderEmptyState(room) {
  const list = ui.els.messageList;
  if (!room) {
    list.append(
      el(
        'div',
        { class: 'empty-state' },
        el('div', { class: 'empty-icon', text: '▤', attrs: { 'aria-hidden': 'true' } }),
        el('h2', { text: 'Belum ada room' }),
        el('p', {
          text: 'Room mewakili satu jenis data atau aktivitas, misalnya Daftar Tugas atau Kalori Harian. Buat room pertama untuk mulai mengobrol dengan data Anda.',
        }),
        el(
          'div',
          { class: 'empty-actions' },
          el('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: '+ Buat Room Pertama',
            dataset: { emptyAction: 'new-room' },
          })
        )
      )
    );
    return;
  }

  const hasActive = (room.sessions ?? []).some((session) => session.status === 'active');
  const actions = el('div', { class: 'empty-actions' });
  if (!hasActive) {
    actions.append(
      el('button', {
        class: 'btn btn-primary',
        type: 'button',
        text: 'Mulai Sesi',
        dataset: { emptyAction: 'start-session' },
      })
    );
  }
  actions.append(
    el('button', {
      class: 'btn btn-secondary',
      type: 'button',
      text: 'Isi Contoh Data',
      dataset: { emptyAction: 'fill-sample' },
    })
  );

  list.append(
    el(
      'div',
      { class: 'empty-state' },
      el('div', { class: 'empty-icon', text: '💬', attrs: { 'aria-hidden': 'true' } }),
      el('h2', { text: `Mulai di “${room.title}”` }),
      el('p', {
        text: 'Kirim data lewat kotak chat atau unggah file. Setiap langkah collecting → processing → analysis → interpretation tercatat di timeline ini.',
      }),
      el(
        'ul',
        { class: 'empty-steps' },
        el('li', { text: '1. Tempel data teks atau unggah file CSV/JSON — sesi aktif dibuat otomatis bila belum ada.' }),
        el('li', { text: '2. Data bermasalah dilaporkan dulu tanpa diubah; data bersih langsung mendapat review + diagram.' }),
        el('li', { text: '3. Akhiri sesi lewat tombol atau EasyTouch untuk rangkuman & visualisasi otomatis.' })
      ),
      actions
    )
  );
}

function renderMessages() {
  const room = activeRoom();
  ui.els.messageList.replaceChildren();
  if (!room) {
    renderEmptyState(null);
    return;
  }
  const messages = room.messages ?? [];
  if (messages.length === 0) {
    renderEmptyState(room);
    return;
  }
  for (const message of messages) {
    if (!isPlainObject(message)) continue;
    ui.els.messageList.append(buildMessageElement(message, room));
  }
}

function renderAll() {
  renderHeader();
  renderSidebar();
  renderMessages();
  updateEasyTouch();
  updateComposer();
}

// ---------------------------------------------------------------------------
// Modal detail: tabel lengkap, masalah, statistik kolom, diagram diperbesar
// ---------------------------------------------------------------------------

function metricCard(label, value, sub) {
  return el(
    'div',
    { class: 'metric-card' },
    el('div', { class: 'metric-label', text: label }),
    el('div', { class: 'metric-value', text: String(value) }),
    sub ? el('div', { class: 'metric-sub', text: sub }) : null
  );
}

function buildMetricGrid(snapshot) {
  const review = snapshot.review;
  const issues = review.issues ?? { total: 0, cleanRowCount: 0, affectedRowCount: 0 };
  return el(
    'div',
    { class: 'metric-grid' },
    metricCard('Baris', review.rowCount ?? 0, `${snapshot.entryCount ?? 0} entri data`),
    metricCard('Kolom', review.columnCount ?? 0, `${review.columns?.length ?? 0} kolom dianalisis`),
    metricCard(
      'Kelengkapan',
      `${Math.round((review.completeness ?? 0) * 100)}%`,
      `${review.filledCells ?? 0} dari ${review.totalCells ?? 0} sel terisi`
    ),
    metricCard('Masalah Data', issues.total ?? 0, `${issues.cleanRowCount ?? 0} baris bersih`)
  );
}

function buildSnapshotOverview(snapshot) {
  const review = snapshot.review;
  const wrap = el('div', { class: 'detail-stack' });

  if (snapshot.mode === 'valid_only') {
    wrap.append(
      el('div', {
        class: 'info-box',
        text:
          `Hanya ${snapshot.processedRowCount} dari ${snapshot.originalRowCount} baris valid yang diproses. ` +
          `Data asli dan ${snapshot.originalIssueCount ?? 0} masalahnya tetap tersimpan dan tidak diubah.`,
      })
    );
  }

  wrap.append(
    el(
      'div',
      { class: 'interpretation-card' },
      el('h3', { text: 'Interpretasi' }),
      el('p', { text: review.interpretation ?? 'Belum ada interpretasi.' })
    )
  );
  wrap.append(buildMetricGrid(snapshot));

  const charts = Array.isArray(snapshot.charts) ? snapshot.charts : [];
  const section = el(
    'div',
    { class: 'detail-section' },
    el('h3', { class: 'section-title', text: `Diagram (${charts.length})` })
  );
  if (charts.length === 0) {
    section.append(
      el('div', { class: 'form-info', text: 'Tidak ada diagram untuk data ini. Pastikan ada baris data yang dapat dianalisis.' })
    );
  } else {
    const grid = el('div', { class: 'chart-grid chart-grid--detail' });
    for (const chart of charts) grid.append(renderChartCard(chart, { width: 520, height: 250, detail: true }));
    section.append(grid);
  }
  wrap.append(section);
  return wrap;
}

function buildColumnStatsTable(review) {
  const columns = Array.isArray(review.columns) ? review.columns : [];
  if (columns.length === 0) {
    return el('p', { class: 'dialog-empty', text: 'Tidak ada kolom data untuk diringkas.' });
  }
  const table = el('table', { class: 'data-table' });
  table.append(
    el(
      'thead',
      {},
      el(
        'tr',
        {},
        el('th', { text: 'Kolom', attrs: { scope: 'col' } }),
        el('th', { text: 'Tipe', attrs: { scope: 'col' } }),
        el('th', { text: 'Terisi', attrs: { scope: 'col' }, class: 'num-cell' }),
        el('th', { text: 'Kosong', attrs: { scope: 'col' }, class: 'num-cell' }),
        el('th', { text: 'Statistik', attrs: { scope: 'col' } }),
        el('th', { text: 'Detail', attrs: { scope: 'col' } })
      )
    )
  );
  const tbody = el('tbody');
  for (const column of columns) {
    let stat;
    let detail;
    if (column.type === 'number') {
      if (column.validCount > 0) {
        stat = `rata-rata ${formatNumberId(column.mean)} · median ${formatNumberId(column.median)}`;
        if (column.invalidCount > 0) stat += ` · ${column.invalidCount} bukan angka`;
        const parts = [`rentang ${formatNumberId(column.min)}–${formatNumberId(column.max)}`];
        if ((column.outliers?.length ?? 0) > 0) parts.push(`${column.outliers.length} nilai menonjol`);
        detail = parts.join(' · ');
      } else {
        stat = `tidak ada angka valid${column.invalidCount > 0 ? ` (${column.invalidCount} bukan angka)` : ''}`;
        detail = '-';
      }
    } else {
      stat = `${column.uniqueCount} nilai unik`;
      const tops = (column.topValues ?? []).map((item) => `"${item.value}" (${item.count})`);
      detail = tops.length > 0 ? `tersering ${tops.join(', ')}` : '-';
    }
    tbody.append(
      el(
        'tr',
        {},
        el('td', { text: column.name }),
        el('td', { text: column.type === 'number' ? 'numerik' : 'teks' }),
        el('td', { class: 'num-cell', text: column.filled }),
        el('td', { class: 'num-cell', text: column.empty }),
        el('td', { text: stat }),
        el('td', { text: detail })
      )
    );
  }
  table.append(tbody);
  return el('div', { class: 'table-scroll' }, table);
}

function buildSnapshotIssues(review, snapshot = null) {
  const wrap = el('div', { class: 'detail-stack' });
  const issues = review.issues ?? {
    total: 0,
    byType: {},
    affectedRows: [],
    affectedRowCount: 0,
    cleanRowCount: 0,
  };

  if (snapshot?.mode === 'valid_only') {
    wrap.append(
      el('div', {
        class: 'info-box',
        text: `Review ini hanya mencakup baris valid. Data asli memiliki ${snapshot.originalIssueCount ?? 0} masalah data yang tidak diubah atau dihapus — buka detail entri data untuk melihat daftarnya.`,
      })
    );
  }

  if (!issues.total) {
    wrap.append(
      el('div', {
        class: 'form-info',
        text: 'Tidak ada masalah data pada bagian yang dianalisis.',
      })
    );
    return wrap;
  }

  wrap.append(
    el('div', {
      class: 'note-box',
      text: `${issues.total} masalah data ditemukan pada ${issues.affectedRowCount ?? 0} baris. Data asli tidak diubah atau dihapus.`,
    })
  );
  wrap.append(
    el(
      'div',
      { class: 'stat-grid' },
      el('div', { class: 'stat-pill' }, el('span', { text: 'Total masalah' }), el('strong', { text: issues.total })),
      el('div', { class: 'stat-pill' }, el('span', { text: 'Baris terdampak' }), el('strong', { text: issues.affectedRowCount ?? 0 })),
      el('div', { class: 'stat-pill' }, el('span', { text: 'Baris bersih' }), el('strong', { text: issues.cleanRowCount ?? 0 }))
    )
  );

  const byType = el('div', { class: 'issue-list' });
  let typeIndex = 0;
  for (const [type, count] of Object.entries(issues.byType ?? {})) {
    if (!count) continue;
    typeIndex += 1;
    byType.append(
      el(
        'div',
        { class: 'issue-card' },
        el('span', { class: 'issue-index', text: String(typeIndex) }),
        el(
          'div',
          { class: 'issue-body' },
          el('div', { class: 'issue-location', text: ISSUE_TYPE_LABELS[type] ?? type }),
          el('p', { class: 'issue-message', text: `${count} kejadian` })
        )
      )
    );
  }
  wrap.append(el('div', { class: 'detail-section' }, el('h3', { class: 'section-title', text: 'Jenis Masalah' }), byType));

  const affected = Array.isArray(issues.affectedRows) ? issues.affectedRows : [];
  if (affected.length > 0) {
    const shown = affected.slice(0, 150).map((index) => index + 1);
    wrap.append(
      el(
        'div',
        { class: 'detail-section' },
        el('h3', { class: 'section-title', text: 'Baris Terdampak' }),
        el('p', {
          class: 'section-subtitle',
          text: `Nomor baris data: ${shown.join(', ')}${affected.length > shown.length ? `, … dan ${affected.length - shown.length} baris lain` : ''}.`,
        })
      )
    );
  }
  return wrap;
}

function buildSnapshotDetailBody(snapshot) {
  return el(
    'div',
    { class: 'detail-stack' },
    buildSnapshotOverview(snapshot),
    el(
      'div',
      { class: 'detail-section' },
      el('h3', { class: 'section-title', text: 'Statistik Kolom' }),
      buildColumnStatsTable(snapshot.review)
    )
  );
}

function buildEntryIssues(entry) {
  const parsed = entry.parsed;
  const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
  const summary = summarizeIssues(issues, parsed.totalRows ?? parsed.rows?.length ?? 0);
  const wrap = el('div', { class: 'detail-stack' });

  if (issues.length === 0) {
    wrap.append(
      el('div', { class: 'form-info', text: 'Tidak ditemukan masalah data pada entri ini.' })
    );
    return wrap;
  }

  wrap.append(
    el('div', {
      class: 'note-box',
      text: `${summary.total} masalah data ditemukan pada ${summary.affectedRowCount} baris. Data asli tidak diubah atau dihapus; tinjau laporan sebelum memproses atau mengunduh data.`,
    })
  );

  const list = el('div', { class: 'issue-list' });
  issues.forEach((issue, index) => {
    const location = [];
    if (Number.isInteger(issue.rowIndex)) location.push(`Baris ${issue.rowIndex + 1}`);
    if (issue.field) location.push(`Kolom "${issue.field}"`);
    const rawShown = formatCell(issue.rawValue);
    list.append(
      el(
        'div',
        { class: 'issue-card' },
        el('span', { class: 'issue-index', text: String(index + 1) }),
        el(
          'div',
          { class: 'issue-body' },
          el('div', {
            class: 'issue-location',
            text:
              (ISSUE_TYPE_LABELS[issue.issueType] ?? issue.issueType ?? 'Masalah') +
              (location.length > 0 ? ` · ${location.join(' · ')}` : ''),
          }),
          el('p', { class: 'issue-message', text: issue.message ?? 'Tidak ada penjelasan.' }),
          rawShown !== ''
            ? el('div', { class: 'issue-raw', text: `Nilai asli: ${truncateText(rawShown, 140)}` })
            : el('div', { class: 'issue-raw', text: 'Nilai asli: (kosong)' })
        )
      )
    );
  });
  wrap.append(list);
  return wrap;
}

function buildFullTable(parsed, { highlightRow = null } = {}) {
  const columns = Array.isArray(parsed.columns) ? parsed.columns : [];
  const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
  const summary = summarizeIssues(issues, parsed.totalRows ?? rows.length);
  const affected = new Set(summary.affectedRows);
  const cellIssues = new Map();
  for (const issue of issues) {
    if (Number.isInteger(issue.rowIndex) && issue.field) {
      const key = `${issue.rowIndex}\u0000${issue.field}`;
      const previous = cellIssues.get(key);
      cellIssues.set(key, previous ? `${previous}; ${issue.message}` : issue.message);
    }
  }

  const wrap = el('div', { class: 'table-scroll' });
  if (columns.length === 0) {
    wrap.append(el('p', { class: 'dialog-empty', text: 'Tidak ada kolom data untuk ditampilkan.' }));
    return wrap;
  }

  const table = el('table', { class: 'data-table' });
  table.append(
    el(
      'thead',
      {},
      el(
        'tr',
        {},
        el('th', { class: 'col-index', text: '#', attrs: { scope: 'col' } }),
        columns.map((column) => el('th', { text: column, attrs: { scope: 'col' } }))
      )
    )
  );
  const tbody = el('tbody');
  let highlightElement = null;

  if (rows.length === 0) {
    tbody.append(
      el(
        'tr',
        {},
        el('td', {
          colSpan: columns.length + 1,
          class: 'dialog-empty',
          text: 'Tidak ada baris data. Periksa tab Masalah Data untuk detailnya.',
        })
      )
    );
  }

  rows.forEach((row, index) => {
    const rowIndex = Number.isInteger(row.rowIndex) ? row.rowIndex : index;
    const isProblem = affected.has(rowIndex);
    const isHighlight =
      highlightRow !== null &&
      highlightRow !== undefined &&
      String(highlightRow) === String(rowIndex);
    const classes = [isProblem ? 'row-problem' : '', isHighlight ? 'row-highlight' : '']
      .filter(Boolean)
      .join(' ');
    const tr = el('tr', {
      class: classes || undefined,
      dataset: { rowIndex: String(rowIndex) },
    });
    tr.append(
      el('td', { class: 'col-index', text: rowIndex + 1, title: `Indeks baris asli: ${rowIndex}` })
    );
    const values = isPlainObject(row.values) ? row.values : {};
    for (const column of columns) {
      const issueText = cellIssues.get(`${rowIndex}\u0000${column}`);
      tr.append(
        el('td', {
          text: formatCell(values[column]),
          class: issueText ? 'cell-problem' : undefined,
          title: issueText ?? undefined,
        })
      );
    }
    if (isHighlight) highlightElement = tr;
    tbody.append(tr);
  });

  table.append(tbody);
  wrap.append(table);
  if (highlightElement) {
    window.requestAnimationFrame(() => {
      highlightElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }
  return wrap;
}

function currentReturnFocus() {
  return ui.detail?.returnFocus ?? document.activeElement;
}

function showDetailModal() {
  if (ui.dialog) closeDialog({ restoreFocus: false });
  ui.els.detailModal.hidden = false;
  window.requestAnimationFrame(() => {
    const closeBtn = ui.els.detailModal.querySelector('[data-close-modal="detail"]');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  });
}

function closeDetail({ restoreFocus = true } = {}) {
  const returnFocus = ui.detail?.returnFocus;
  ui.detail = null;
  ui.els.detailModal.hidden = true;
  if (restoreFocus && returnFocus && typeof returnFocus.focus === 'function') {
    try {
      returnFocus.focus({ preventScroll: true });
    } catch {
      /* elemen asal mungkin sudah tidak ada di DOM */
    }
  }
}

function openEntryDetail(entryId, { tab = 'table', highlightRow = null } = {}) {
  const room = activeRoom();
  if (!room) {
    showToast('Pilih room terlebih dahulu untuk membuka detail data.', 'error');
    return;
  }
  const found = findEntry(room, entryId);
  if (!found || !found.entry?.parsed) {
    showToast('Data yang diminta tidak ditemukan di room ini.', 'error');
    return;
  }
  const reviewSnapshot = findEntryReviewSnapshot(room, entryId);
  const tabs = [
    { id: 'table', label: `Tabel Data (${found.entry.parsed.rows?.length ?? 0})` },
    { id: 'issues', label: `Masalah Data (${found.entry.parsed.issues?.length ?? 0})` },
  ];
  if (reviewSnapshot) tabs.push({ id: 'review', label: 'Review & Diagram' });
  const returnFocus = currentReturnFocus();
  ui.detail = {
    type: 'entry',
    entryId,
    tabs,
    activeTab: tabs.some((item) => item.id === tab) ? tab : 'table',
    highlightRow,
    returnFocus,
  };
  renderDetail();
  showDetailModal();
}

function openSnapshotDetail(snapshot, { messageId = null } = {}) {
  if (!isSnapshotPayload(snapshot)) {
    showToast('Rangkuman tidak dapat ditampilkan karena datanya tidak lengkap.', 'error');
    return;
  }
  const review = snapshot.review;
  const totalIssues = review.issues?.total ?? 0;
  const tabs = [
    { id: 'overview', label: 'Ringkasan & Diagram' },
    { id: 'columns', label: `Statistik Kolom (${review.columnCount ?? 0})` },
    { id: 'issues', label: `Masalah Data (${totalIssues})` },
  ];
  const returnFocus = currentReturnFocus();
  ui.detail = {
    type: 'snapshot',
    snapshot,
    tabs,
    activeTab: 'overview',
    messageId,
    returnFocus,
  };
  renderDetail();
  showDetailModal();
}

function renderDetail() {
  const detail = ui.detail;
  if (!detail) return;
  const { els } = ui;
  els.detailTabs.replaceChildren();
  els.detailBody.replaceChildren();
  els.detailFooter.replaceChildren();

  let eyebrow = 'Detail';
  let title = '';
  let subtitle = '';
  let bodyNode = null;
  const footerButtons = [];

  if (detail.type === 'entry') {
    const room = activeRoom();
    const found = room ? findEntry(room, detail.entryId) : null;
    if (!found || !found.entry?.parsed) {
      closeDetail({ restoreFocus: false });
      showToast('Data tidak ditemukan di room ini.', 'error');
      return;
    }
    const { session, entry } = found;
    const parsed = entry.parsed;
    const issueCount = parsed.issues?.length ?? 0;
    const cleanCount = getCleanRows(parsed).length;

    eyebrow = `Detail Data · ${session.code}`;
    title = entry.source === 'file' && entry.fileName ? `File: ${entry.fileName}` : 'Data Teks';
    subtitle =
      `${String(parsed.format ?? '-').toUpperCase()} · ${parsed.rows?.length ?? 0} baris · ` +
      `${parsed.columns?.length ?? 0} kolom · ${formatDateTime(entry.createdAt)} · ` +
      `Status: ${STATUS_LABELS[entry.status] ?? 'Tidak diketahui'}`;

    if (detail.activeTab === 'issues') {
      bodyNode = buildEntryIssues(entry);
    } else if (detail.activeTab === 'review') {
      const snapshot = findEntryReviewSnapshot(room, detail.entryId);
      bodyNode = snapshot
        ? buildSnapshotDetailBody(snapshot)
        : el('div', { class: 'form-info', text: 'Belum ada review untuk data ini.' });
    } else {
      bodyNode = buildFullTable(parsed, { highlightRow: detail.highlightRow });
    }

    footerButtons.push(
      el('button', {
        class: 'btn btn-secondary',
        type: 'button',
        text: 'Unduh CSV (data asli)',
        dataset: { detailDownload: 'entry-csv' },
      })
    );
    if (issueCount > 0 && cleanCount > 0) {
      footerButtons.push(
        el('button', {
          class: 'btn btn-secondary',
          type: 'button',
          text: `Unduh ${cleanCount} baris valid (CSV)`,
          dataset: { detailDownload: 'entry-valid-csv' },
        })
      );
    }
  } else {
    const snapshot = detail.snapshot;
    const review = snapshot.review;
    eyebrow = `Detail Rangkuman · ${SCOPE_LABELS[snapshot.scope] ?? snapshot.scope ?? 'Rangkuman'}`;
    title = snapshot.title ?? 'Rangkuman';
    const codes = Array.isArray(snapshot.sessionCodes) ? snapshot.sessionCodes.join(', ') : '';
    subtitle =
      `${codes ? `Sesi ${codes} · ` : ''}Dibuat ${formatDateTime(snapshot.generatedAt)} · ` +
      `${review.rowCount ?? 0} baris · ${review.columnCount ?? 0} kolom`;

    if (detail.activeTab === 'columns') {
      bodyNode = el(
        'div',
        { class: 'detail-stack' },
        el('div', { class: 'detail-section' }, el('h3', { class: 'section-title', text: 'Statistik per Kolom' }), buildColumnStatsTable(review))
      );
    } else if (detail.activeTab === 'issues') {
      bodyNode = buildSnapshotIssues(review, snapshot);
    } else {
      bodyNode = buildSnapshotOverview(snapshot);
    }

    footerButtons.push(
      el('button', {
        class: 'btn btn-primary',
        type: 'button',
        text: 'Unduh Markdown',
        dataset: { detailDownload: 'snapshot-md' },
      }),
      el('button', {
        class: 'btn btn-secondary',
        type: 'button',
        text: 'Unduh JSON',
        dataset: { detailDownload: 'snapshot-json' },
      })
    );
  }

  for (const tab of detail.tabs) {
    const selected = tab.id === detail.activeTab;
    els.detailTabs.append(
      el('button', {
        class: 'tab-btn',
        type: 'button',
        text: tab.label,
        dataset: { detailTab: tab.id },
        attrs: {
          role: 'tab',
          'aria-selected': String(selected),
          tabindex: selected ? '0' : '-1',
        },
      })
    );
  }
  els.detailEyebrow.textContent = eyebrow;
  els.detailTitle.textContent = title;
  els.detailSubtitle.textContent = subtitle;
  if (bodyNode) els.detailBody.append(bodyNode);
  els.detailFooter.append(...footerButtons);
}

function handleDetailDownload(kind) {
  const detail = ui.detail;
  if (!detail) return;
  if (kind === 'snapshot-md' || kind === 'snapshot-json') {
    performSnapshotDownload(detail.snapshot, kind === 'snapshot-json' ? 'json' : 'md');
  } else if (detail.type === 'entry') {
    performEntryDownload(detail.entryId, { validOnly: kind === 'entry-valid-csv' });
  }
}

// ---------------------------------------------------------------------------
// Ekspor & unduh
// ---------------------------------------------------------------------------

function slugify(text) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'data';
}

function triggerDownload(fileName, content, mimeType) {
  try {
    const result = downloadTextFile(fileName, content, { mimeType });
    showToast(`File "${result.fileName}" berhasil diunduh.`, 'success');
    return true;
  } catch (error) {
    showToast(describeError(error), 'error');
    return false;
  }
}

function entryFileBase(entry) {
  const rawName =
    entry.source === 'file' && entry.fileName ? entry.fileName.replace(/\.[^.]+$/, '') : 'teks';
  return slugify(rawName || 'teks');
}

function performEntryDownload(entryId, { validOnly = false } = {}) {
  const room = activeRoom();
  const found = room ? findEntry(room, entryId) : null;
  if (!found || !found.entry?.parsed) {
    showToast('Data yang ingin diunduh tidak ditemukan.', 'error');
    return false;
  }
  const { session, entry } = found;
  const parsed = entry.parsed;
  const rows = validOnly ? getCleanRows(parsed) : parsed.rows ?? [];
  if (validOnly && rows.length === 0) {
    showToast('Tidak ada baris valid yang dapat diunduh.', 'error');
    return false;
  }
  let csv;
  try {
    csv = rowsToCsv(rows, parsed.columns);
  } catch (error) {
    showToast(describeError(error), 'error');
    return false;
  }
  const name = `data-${session.code}-${entryFileBase(entry)}${validOnly ? '-valid' : ''}.csv`;
  return triggerDownload(name, csv, 'text/csv;charset=utf-8');
}

function snapshotFileBase(snapshot) {
  const codes =
    Array.isArray(snapshot.sessionCodes) && snapshot.sessionCodes.length > 0
      ? snapshot.sessionCodes.join('-')
      : slugify(snapshot.label ?? snapshot.title ?? 'ringkasan');
  if (snapshot.scope === 'all') return 'ringkasan-semua-sesi';
  if (snapshot.scope === 'range') return slugify(`ringkasan-rentang-${snapshot.label ?? codes}`);
  return slugify(`ringkasan-sesi-${codes}`);
}

function performSnapshotDownload(snapshot, format) {
  if (!isSnapshotPayload(snapshot)) {
    showToast('Rangkuman tidak valid untuk diunduh.', 'error');
    return false;
  }
  try {
    const content = format === 'json' ? snapshotToJson(snapshot) : snapshotToMarkdown(snapshot);
    const name = `${snapshotFileBase(snapshot)}.${format === 'json' ? 'json' : 'md'}`;
    return triggerDownload(
      name,
      content,
      format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8'
    );
  } catch (error) {
    showToast(describeError(error), 'error');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Dialog serbaguna
// ---------------------------------------------------------------------------

function clearFormError(errorEl) {
  if (!errorEl) return;
  errorEl.hidden = true;
  errorEl.textContent = '';
}

function showFormError(errorEl, message) {
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.hidden = false;
}

function formField(labelText, control, hintText = '') {
  return el(
    'label',
    { class: 'form-field' },
    el('span', { class: 'form-label', text: labelText }),
    control,
    hintText ? el('span', { class: 'form-hint', text: hintText }) : null
  );
}

function cancelButton(label = 'Batal') {
  return el('button', {
    class: 'btn btn-secondary',
    type: 'button',
    text: label,
    dataset: { dialogCancel: 'true' },
  });
}

function openDialog({ kind, title, subtitle = '', build }) {
  const previousFocus = ui.detail?.returnFocus ?? document.activeElement;
  if (ui.detail) closeDetail({ restoreFocus: false });
  ui.dialog = { kind, returnFocus: previousFocus };
  const { els } = ui;
  els.dialogTitle.textContent = title;
  els.dialogSubtitle.textContent = subtitle;
  els.dialogSubtitle.hidden = subtitle === '';
  els.dialogBody.replaceChildren();
  build(els.dialogBody, { closeDialog });
  els.dialogModal.hidden = false;
  window.requestAnimationFrame(() => {
    if (!ui.dialog) return;
    const target =
      els.dialogBody.querySelector('[data-autofocus]') ||
      els.dialogBody.querySelector(
        'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])'
      ) ||
      els.dialogModal.querySelector('[data-close-modal="dialog"]');
    if (!target) return;
    target.focus({ preventScroll: true });
    if (target.tagName === 'INPUT' && typeof target.select === 'function' && target.type !== 'radio' && target.type !== 'checkbox') {
      target.select();
    }
  });
}

function closeDialog({ restoreFocus = true } = {}) {
  const returnFocus = ui.dialog?.returnFocus;
  ui.dialog = null;
  ui.search = null;
  ui.els.dialogModal.hidden = true;
  ui.els.dialogBody.replaceChildren();
  if (restoreFocus && returnFocus && typeof returnFocus.focus === 'function') {
    try {
      returnFocus.focus({ preventScroll: true });
    } catch {
      /* elemen asal mungkin sudah tidak ada */
    }
  }
}

// ---------------------------------------------------------------------------
// Dialog: buat room & konfirmasi
// ---------------------------------------------------------------------------

function openRoomDialog() {
  openDialog({
    kind: 'room',
    title: 'Buat Room Baru',
    subtitle: 'Room mewakili satu jenis data atau aktivitas.',
    build(body, { closeDialog }) {
      const titleInput = el('input', {
        class: 'form-input',
        id: 'room-title-input',
        type: 'text',
        maxLength: 60,
        placeholder: 'mis. Daftar Tugas, Kalori Harian',
        autocomplete: 'off',
        dataset: { autofocus: 'true' },
      });
      const topicSelect = el(
        'select',
        { class: 'form-select', id: 'room-topic-select' },
        TOPIC_OPTIONS.map((option) => el('option', { value: option.value, text: option.label }))
      );
      const customInput = el('input', {
        class: 'form-input',
        id: 'room-topic-custom',
        type: 'text',
        maxLength: 40,
        placeholder: 'mis. stok_gudang, keuangan',
        autocomplete: 'off',
        disabled: true,
      });
      const customField = formField('Nama topik kustom', customInput);
      customField.hidden = true;
      const errorEl = el('p', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });

      topicSelect.addEventListener('change', () => {
        const custom = topicSelect.value === 'custom';
        customField.hidden = !custom;
        customInput.disabled = !custom;
        if (custom) customInput.focus();
        else customInput.value = '';
        clearFormError(errorEl);
      });
      titleInput.addEventListener('input', () => clearFormError(errorEl));
      customInput.addEventListener('input', () => clearFormError(errorEl));

      const form = el(
        'form',
        { class: 'dialog-form', novalidate: true },
        formField('Nama room', titleInput),
        formField('Jenis topik', topicSelect),
        customField,
        errorEl,
        el(
          'div',
          { class: 'dialog-actions' },
          cancelButton(),
          el('button', { class: 'btn btn-primary', type: 'submit', text: 'Simpan Room' })
        )
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        clearFormError(errorEl);
        let topicType = topicSelect.value;
        if (topicType === 'custom') {
          topicType = customInput.value.trim();
          if (topicType === '') {
            showFormError(errorEl, 'Nama topik kustom wajib diisi.');
            customInput.focus();
            return;
          }
        }
        try {
          const created = createRoomInState(ui.state, {
            title: titleInput.value,
            topicType,
            createdAt: new Date().toISOString(),
          });
          commit(created.state, { toastMessage: `Room "${created.room.title}" dibuat.` });
          closeDialog();
        } catch (error) {
          showFormError(errorEl, describeError(error));
          titleInput.focus();
        }
      });
      body.append(form);
    },
  });
}

function openConfirmDialog({
  title,
  message,
  confirmLabel = 'Ya, lanjutkan',
  cancelLabel = 'Batal',
  danger = false,
  onConfirm,
}) {
  openDialog({
    kind: 'confirm',
    title,
    build(body, { closeDialog }) {
      const errorEl = el('p', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });
      const cancel = cancelButton(cancelLabel);
      const confirm = el('button', {
        class: danger ? 'btn btn-danger' : 'btn btn-primary',
        type: 'submit',
        text: confirmLabel,
        dataset: danger ? {} : { autofocus: 'true' },
      });
      if (danger) cancel.dataset.autofocus = 'true';
      const form = el(
        'form',
        { class: 'dialog-form', novalidate: true },
        el('p', { class: 'confirm-message', text: message }),
        errorEl,
        el('div', { class: 'dialog-actions' }, cancel, confirm)
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        clearFormError(errorEl);
        try {
          const shouldClose = onConfirm();
          if (shouldClose !== false) closeDialog();
        } catch (error) {
          showFormError(errorEl, describeError(error));
        }
      });
      body.append(form);
    },
  });
}

function openDeleteRoomConfirm(roomId) {
  const room = ui.state.rooms.find((item) => item.id === roomId);
  if (!room) return;
  openConfirmDialog({
    title: 'Hapus room?',
    message:
      `Room "${room.title}" beserta ${room.sessions?.length ?? 0} sesi dan seluruh data/pesannya akan ` +
      'dihapus permanen dari perangkat ini. Tindakan ini tidak dapat dibatalkan.',
    confirmLabel: 'Hapus Room',
    danger: true,
    onConfirm() {
      const next = deleteRoomInState(ui.state, roomId);
      commit(next, { toastMessage: `Room "${room.title}" dihapus.` });
      return true;
    },
  });
}

function openEndSessionConfirm() {
  const room = activeRoom();
  if (!room) {
    showToast('Buat room terlebih dahulu.', 'error');
    return;
  }
  const active = getActiveSession(room);
  if (!active) {
    showToast('Tidak ada sesi aktif yang dapat diakhiri.', 'info');
    return;
  }
  openConfirmDialog({
    title: `Akhiri Sesi ${active.code}?`,
    message:
      `Sistem akan menutup sesi ${active.code}, menyimpan rangkuman, lalu mengirim rangkuman + ` +
      'visualisasi otomatis ke chat. Data yang belum ditindaklanjuti tetap tersimpan apa adanya.',
    confirmLabel: 'Akhiri Sesi',
    danger: true,
    onConfirm() {
      const result = closeActiveSessionInState(ui.state, { at: new Date().toISOString() });
      commit(result.state, {
        scroll: true,
        toastMessage: `Sesi ${result.session.code} diakhiri. Rangkuman & visualisasi dikirim ke chat.`,
      });
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// Dialog: rangkum & visualisasi, olah rentang sesi
// ---------------------------------------------------------------------------

function runRangeViz(rawValue, errorEl) {
  const selector = String(rawValue ?? '').trim();
  if (selector === '') {
    showFormError(errorEl, 'Rentang sesi wajib diisi, contoh: S-01..S-03.');
    return false;
  }
  try {
    const result = buildRoomVizInState(ui.state, {
      selector,
      at: new Date().toISOString(),
    });
    commit(result.state, {
      scroll: true,
      toastMessage: `${result.snapshot.title} dikirim ke chat.`,
    });
    return true;
  } catch (error) {
    showFormError(errorEl, describeError(error));
    return false;
  }
}

function openVizDialog() {
  const room = activeRoom();
  if (!room) {
    showToast('Pilih room terlebih dahulu.', 'error');
    return;
  }
  const closed = (room.sessions ?? []).filter((session) => session.status === 'closed');

  if (closed.length === 0) {
    openDialog({
      kind: 'viz',
      title: 'Rangkum & Visualisasi',
      subtitle: `Room "${room.title}"`,
      build(body, { closeDialog }) {
        body.append(
          el(
            'div',
            { class: 'dialog-form' },
            el('p', {
              class: 'form-info',
              text:
                'Belum ada sesi tertutup di room ini. Mulai sesi, kirim data, lalu akhiri sesi agar dapat ' +
                'dirangkum. Sesi yang masih aktif tidak disertakan.',
            }),
            el(
              'div',
              { class: 'dialog-actions' },
              el('button', {
                class: 'btn btn-secondary',
                type: 'button',
                text: 'Tutup',
                dataset: { autofocus: 'true', dialogCancel: 'true' },
              })
            )
          )
        );
      },
    });
    return;
  }

  openDialog({
    kind: 'viz',
    title: 'Rangkum & Visualisasi',
    subtitle: 'Gabungkan sesi tertutup lalu buat rangkuman + diagram di chat.',
    build(body, { closeDialog }) {
      const radios = {};
      const makeOption = (value, title, description) => {
        const input = el('input', { type: 'radio', name: 'viz-scope', value });
        radios[value] = input;
        return el(
          'label',
          { class: 'viz-option' },
          input,
          el('strong', { text: title }),
          el('small', { text: description })
        );
      };
      const options = el(
        'div',
        { class: 'viz-options' },
        makeOption('all', 'Semua sesi', 'Gabungan seluruh sesi tertutup'),
        makeOption('single', 'Satu sesi', 'Pilih satu sesi yang sudah selesai'),
        makeOption('range', 'Rentang', 'Contoh: S-01..S-03')
      );
      radios.all.checked = true;
      radios.all.dataset.autofocus = 'true';

      const singleSelect = el(
        'select',
        { class: 'form-select', attrs: { 'aria-label': 'Sesi yang dirangkum' } },
        closed.map((session) =>
          el('option', {
            value: session.code,
            text: `${session.code} — ${session.entries?.length ?? 0} entri`,
          })
        )
      );
      const singleField = el(
        'div',
        { class: 'form-field' },
        el('span', { class: 'form-label', text: 'Sesi yang dirangkum' }),
        singleSelect
      );
      singleField.hidden = true;

      const rangeInput = el('input', {
        class: 'form-input',
        type: 'text',
        placeholder: 'S-01..S-03',
        autocomplete: 'off',
        spellcheck: false,
        attrs: { 'aria-label': 'Rentang kode sesi' },
      });
      const rangeField = el(
        'div',
        { class: 'form-field' },
        el('span', { class: 'form-label', text: 'Rentang kode sesi' }),
        rangeInput,
        el('span', { class: 'form-hint', text: 'Hanya sesi tertutup dalam rentang yang disertakan.' })
      );
      rangeField.hidden = true;

      const errorEl = el('p', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });
      const sync = () => {
        const value = radios.all.checked ? 'all' : radios.single.checked ? 'single' : 'range';
        singleField.hidden = value !== 'single';
        singleSelect.disabled = value !== 'single';
        rangeField.hidden = value !== 'range';
        rangeInput.disabled = value !== 'range';
        clearFormError(errorEl);
      };
      Object.values(radios).forEach((radio) => radio.addEventListener('change', sync));
      sync();
      rangeInput.addEventListener('input', () => clearFormError(errorEl));

      const form = el(
        'form',
        { class: 'dialog-form', novalidate: true },
        options,
        singleField,
        rangeField,
        el('p', {
          class: 'form-hint',
          text: 'Hanya sesi berstatus selesai yang dapat dirangkum; sesi aktif tidak disertakan.',
        }),
        errorEl,
        el(
          'div',
          { class: 'dialog-actions' },
          cancelButton('Batal'),
          el('button', { class: 'btn btn-primary', type: 'submit', text: 'Buat Rangkuman' })
        )
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        clearFormError(errorEl);
        if (radios.range.checked) {
          if (runRangeViz(rangeInput.value, errorEl)) closeDialog();
          return;
        }
        const selector = radios.all.checked ? 'all' : singleSelect.value;
        try {
          const result = buildRoomVizInState(ui.state, {
            selector,
            at: new Date().toISOString(),
          });
          commit(result.state, {
            scroll: true,
            toastMessage: `${result.snapshot.title} dikirim ke chat.`,
          });
          closeDialog();
        } catch (error) {
          showFormError(errorEl, describeError(error));
        }
      });
      body.append(form);
    },
  });
}

function openRangeDialog() {
  const room = activeRoom();
  if (!room) {
    showToast('Pilih room terlebih dahulu.', 'error');
    return;
  }
  openDialog({
    kind: 'range',
    title: 'Olah Rentang Sesi',
    subtitle: 'Buat rangkuman + visualisasi untuk rentang kode sesi.',
    build(body, { closeDialog }) {
      const input = el('input', {
        class: 'form-input',
        type: 'text',
        placeholder: 'S-01..S-03',
        autocomplete: 'off',
        spellcheck: false,
        dataset: { autofocus: 'true' },
        attrs: { 'aria-label': 'Rentang kode sesi' },
      });
      const errorEl = el('p', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });
      input.addEventListener('input', () => clearFormError(errorEl));
      const form = el(
        'form',
        { class: 'dialog-form', novalidate: true },
        formField(
          'Rentang sesi',
          input,
          'Format S-xx..S-yy, contoh S-01..S-03. Hanya sesi tertutup yang diproses.'
        ),
        el('p', {
          class: 'form-hint',
          text: 'Sesi aktif dan sesi di luar rentang tidak disertakan.',
        }),
        errorEl,
        el(
          'div',
          { class: 'dialog-actions' },
          cancelButton('Batal'),
          el('button', { class: 'btn btn-primary', type: 'submit', text: 'Rangkum Rentang' })
        )
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (runRangeViz(input.value, errorEl)) closeDialog();
      });
      body.append(form);
    },
  });
}

// ---------------------------------------------------------------------------
// Dialog: unduh data & rangkuman
// ---------------------------------------------------------------------------

function openDownloadDialog() {
  const room = activeRoom();
  if (!room) {
    showToast('Pilih room terlebih dahulu.', 'error');
    return;
  }
  openDialog({
    kind: 'download',
    title: 'Unduh Data & Rangkuman',
    subtitle: `Room "${room.title}"`,
    build(body, { closeDialog }) {
      const errorEl = el('p', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });
      const entries = [];
      const sessions = room.sessions ?? [];
      for (let s = sessions.length - 1; s >= 0; s -= 1) {
        const session = sessions[s];
        const sessionEntries = session.entries ?? [];
        for (let e = sessionEntries.length - 1; e >= 0; e -= 1) {
          const entry = sessionEntries[e];
          if (entry?.parsed) entries.push({ session, entry });
        }
      }

      // Bagian data (CSV)
      const dataSection = el(
        'div',
        { class: 'download-section' },
        el('h3', { text: `Data (CSV) · ${entries.length} entri` })
      );
      if (entries.length === 0) {
        dataSection.append(
          el('p', { class: 'dialog-empty', text: 'Belum ada data yang dikumpulkan di room ini.' })
        );
      } else {
        const list = el('div', { class: 'download-list' });
        for (const { session, entry } of entries) {
          const parsed = entry.parsed;
          const issues = parsed.issues ?? [];
          const cleanCount = getCleanRows(parsed).length;
          const titleText =
            `${session.code} · ${entry.source === 'file' && entry.fileName ? entry.fileName : 'Data teks'}` +
            ` · ${parsed.rows?.length ?? 0} baris`;
          const meta =
            `${String(parsed.format ?? '-').toUpperCase()} · ` +
            `${STATUS_LABELS[entry.status] ?? 'Status tidak diketahui'} · ` +
            (issues.length > 0 ? `${issues.length} masalah data` : 'tanpa masalah data');
          const actions = el(
            'div',
            { class: 'download-row-actions' },
            el('button', {
              class: 'btn btn-small btn-secondary',
              type: 'button',
              text: 'CSV',
              dataset: { downloadEntry: entry.id, valid: 'false' },
              attrs: { 'aria-label': `Unduh CSV ${titleText}`, title: 'Unduh data asli apa adanya' },
            })
          );
          if (issues.length > 0 && cleanCount > 0) {
            actions.append(
              el('button', {
                class: 'btn btn-small btn-secondary',
                type: 'button',
                text: `CSV valid (${cleanCount})`,
                dataset: { downloadEntry: entry.id, valid: 'true' },
                attrs: { 'aria-label': `Unduh ${cleanCount} baris valid dari ${titleText}` },
              })
            );
          }
          list.append(
            el(
              'div',
              { class: 'download-row' },
              el(
                'div',
                { class: 'download-row-info' },
                el('span', { class: 'download-row-title', text: titleText, title: titleText }),
                el('span', { class: 'download-row-meta', text: meta })
              ),
              actions
            )
          );
        }
        dataSection.append(list);
      }

      // Bagian rangkuman
      const summarySection = el(
        'div',
        { class: 'download-section' },
        el('h3', { text: 'Rangkuman & Visualisasi' })
      );
      const hasClosed = (room.sessions ?? []).some((session) => session.status === 'closed');
      if (!hasClosed) {
        summarySection.append(
          el('p', {
            class: 'dialog-empty',
            text:
              'Belum ada sesi tertutup. Akhiri sesi terlebih dahulu untuk membuat rangkuman yang dapat diunduh.',
          })
        );
      } else {
        summarySection.append(
          el('p', {
            class: 'form-hint',
            text: 'Rangkuman gabungan seluruh sesi tertutup (sesi aktif tidak disertakan).',
          }),
          el(
            'div',
            { class: 'download-buttons' },
            el('button', {
              class: 'btn btn-primary',
              type: 'button',
              text: 'Rangkuman Markdown',
              dataset: { downloadSummary: 'md' },
            }),
            el('button', {
              class: 'btn btn-secondary',
              type: 'button',
              text: 'Rangkuman JSON',
              dataset: { downloadSummary: 'json' },
            })
          )
        );
      }

      body.append(
        el(
          'div',
          { class: 'dialog-form' },
          dataSection,
          summarySection,
          errorEl,
          el(
            'div',
            { class: 'dialog-actions' },
            el('button', {
              class: 'btn btn-secondary',
              type: 'button',
              text: 'Tutup',
              dataset: { dialogCancel: 'true' },
            })
          )
        )
      );
    },
  });
}

// ---------------------------------------------------------------------------
// Dialog: pencarian data & pesan
// ---------------------------------------------------------------------------

function buildHighlightedText(text, query, caseSensitive = false) {
  const source = String(text ?? '');
  const needle = String(query ?? '').trim();
  const frag = document.createDocumentFragment();
  if (needle === '') {
    frag.append(document.createTextNode(source));
    return frag;
  }
  const haystack = caseSensitive ? source : source.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  let from = 0;
  let index = haystack.indexOf(target, from);
  let guard = 0;
  while (index !== -1 && guard < 60) {
    if (index > from) frag.append(document.createTextNode(source.slice(from, index)));
    frag.append(el('mark', { text: source.slice(index, index + needle.length) }));
    from = index + needle.length;
    index = haystack.indexOf(target, from);
    guard += 1;
  }
  if (from < source.length) frag.append(document.createTextNode(source.slice(from)));
  return frag;
}

function messageSnippet(message, query, caseSensitive) {
  const content = typeof message.content === 'string' ? message.content : '';
  const needle = query.trim();
  if (!content) return 'Pesan berisi data terstruktur. Klik untuk membuka di timeline.';
  const haystack = caseSensitive ? content : content.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  const index = needle ? haystack.indexOf(target) : -1;
  if (index === -1) return truncateText(content, 150);
  const start = Math.max(0, index - 50);
  const end = Math.min(content.length, index + needle.length + 90);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  const raw = `${prefix}${content.slice(start, end)}${suffix}`;
  const frag = document.createDocumentFragment();
  frag.append(buildHighlightedText(raw, needle, caseSensitive));
  return frag;
}

function openSearchDialog({ focusData = false } = {}) {
  const room = activeRoom();
  if (!room) {
    showToast('Pilih room terlebih dahulu untuk mencari.', 'error');
    return;
  }
  openDialog({
    kind: 'search',
    title: 'Cari Data & Pesan',
    subtitle: `Telusuri baris data dan riwayat pesan di room “${room.title}”.`,
    build(body, { closeDialog }) {
      const input = el('input', {
        class: 'form-input',
        type: 'search',
        placeholder: 'Kata kunci, mis. Ani atau S-01',
        autocomplete: 'off',
        spellcheck: false,
        dataset: { autofocus: 'true' },
        attrs: { 'aria-label': 'Kata kunci pencarian' },
      });
      const scopeSelect = el(
        'select',
        { class: 'form-select', attrs: { 'aria-label': 'Cakupan pencarian' } },
        el('option', { value: 'all', text: 'Pesan & data' }),
        el('option', { value: 'messages', text: 'Pesan saja' }),
        el('option', { value: 'data', text: 'Data saja' })
      );
      if (focusData) scopeSelect.value = 'data';
      const caseLabel = el('label', { class: 'search-check' });
      const caseInput = el('input', { type: 'checkbox' });
      caseLabel.append(caseInput, document.createTextNode('Peka huruf besar/kecil'));

      const summaryEl = el('div', { class: 'search-summary', attrs: { 'aria-live': 'polite' } });
      const resultsEl = el('div', { class: 'search-results' });

      const runSearch = () => {
        const query = input.value.trim();
        resultsEl.replaceChildren();
        summaryEl.textContent = '';
        if (query === '') {
          resultsEl.append(
            el('div', {
              class: 'search-empty',
              text: 'Ketik kata kunci untuk mencari baris data (semua kolom) dan pesan di room ini.',
            })
          );
          return;
        }
        const caseSensitive = caseInput.checked;
        const scope = scopeSelect.value;
        const currentRoom = activeRoom();

        if (scope === 'all' || scope === 'messages') {
          ui.search = { query, caseSensitive };
          const messageResults = searchMessages(currentRoom.messages ?? [], query, { caseSensitive });
          if (messageResults.length > 0) {
            resultsEl.append(
              el('h3', { class: 'search-section-title', text: `Pesan (${messageResults.length})` })
            );
            const list = el('div', { class: 'search-results-list' });
            for (const item of messageResults.slice(0, 40)) {
              const msg = item.message;
              const snippet = messageSnippet(msg, query, caseSensitive);
              const button = el(
                'button',
                {
                  class: 'search-result',
                  type: 'button',
                  dataset: { jumpMessage: msg.id },
                },
                el(
                  'span',
                  { class: 'search-result-head' },
                  el('span', { class: 'badge badge--kind', text: KIND_LABELS[msg.kind] ?? msg.kind ?? 'Teks' }),
                  msg.sessionCode ? el('span', { class: 'badge badge--accent', text: msg.sessionCode }) : null,
                  el('span', { text: msg.sender === 'user' ? 'Anda' : 'Sistem' }),
                  el('span', { text: formatDateTime(msg.createdAt) })
                ),
                el('span', { class: 'search-result-snippet' }, snippet)
              );
              list.append(button);
            }
            resultsEl.append(list);
            if (messageResults.length > 40) {
              resultsEl.append(
                el('p', {
                  class: 'form-hint',
                  text: `Menampilkan 40 dari ${messageResults.length} pesan yang cocok. Persempit kata kunci untuk hasil lain.`,
                })
              );
            }
          }
        }

        if (scope === 'all' || scope === 'data') {
          let dataResults = [];
          try {
            dataResults = searchRoomData(currentRoom, query, { caseSensitive });
          } catch (error) {
            resultsEl.append(el('div', { class: 'form-error', text: describeError(error) }));
          }
          if (dataResults.length > 0) {
            resultsEl.append(
              el('h3', { class: 'search-section-title', text: `Data (${dataResults.length} baris cocok)` })
            );
            const list = el('div', { class: 'search-results-list' });
            for (const item of dataResults.slice(0, 60)) {
              const rowValues = isPlainObject(item.row?.values) ? item.row.values : {};
              const preview = Object.keys(rowValues)
                .slice(0, 4)
                .map((key) => `${key}: ${truncateText(formatCell(rowValues[key] || '(kosong)'), 40)}`)
                .join(' · ');
              list.append(
                el(
                  'button',
                  {
                    class: 'search-result',
                    type: 'button',
                    dataset: {
                      jumpEntry: item.entryId,
                      rowIndex: String(item.rowIndex),
                    },
                  },
                  el(
                    'span',
                    { class: 'search-result-head' },
                    el('span', { class: 'badge badge--accent', text: item.sessionCode ?? '-' }),
                    el('span', {
                      text: `${item.source === 'file' && item.fileName ? item.fileName : 'Data teks'} · baris ${item.rowIndex + 1}`,
                    }),
                    el('span', { class: 'badge badge--ok', text: `cocok di: ${item.matchedFields.join(', ')}` })
                  ),
                  el(
                    'span',
                    { class: 'search-result-snippet' },
                    buildHighlightedText(preview, query, caseSensitive)
                  )
                )
              );
            }
            resultsEl.append(list);
            if (dataResults.length > 60) {
              resultsEl.append(
                el('p', {
                  class: 'form-hint',
                  text: `Menampilkan 60 dari ${dataResults.length} baris yang cocok. Persempit kata kunci untuk hasil lain.`,
                })
              );
            }
          }
        }

        if (resultsEl.childNodes.length === 0) {
          resultsEl.append(
            el('div', {
              class: 'search-empty',
              text: `Tidak ada pesan atau baris data yang cocok dengan “${query}”.`,
            })
          );
          summaryEl.textContent = '0 hasil ditemukan.';
        } else {
          const count = resultsEl.querySelectorAll('.search-result').length;
          summaryEl.textContent = `${count} hasil ditampilkan untuk “${query}”${caseSensitive ? ' (peka huruf)' : ''}.`;
        }
      };

      let debounce = null;
      input.addEventListener('input', () => {
        window.clearTimeout(debounce);
        debounce = window.setTimeout(runSearch, 160);
      });
      scopeSelect.addEventListener('change', () => {
        window.clearTimeout(debounce);
        if (scopeSelect.value === 'data') {
          // Pencarian data saja tidak memerlukan penyorotan pesan.
          ui.search = null;
        }
        runSearch();
      });
      caseInput.addEventListener('change', runSearch);

      const form = el(
        'form',
        {
          class: 'dialog-form',
          novalidate: true,
          attrs: { role: 'search' },
        },
        el('div', { class: 'search-controls' }, input, scopeSelect, caseLabel),
        summaryEl,
        resultsEl
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        window.clearTimeout(debounce);
        runSearch();
      });

      resultsEl.addEventListener('click', (event) => {
        const messageBtn = event.target.closest('[data-jump-message]');
        if (messageBtn) {
          const messageId = messageBtn.dataset.jumpMessage;
          closeDialog({ restoreFocus: false });
          focusMessage(messageId);
          return;
        }
        const entryBtn = event.target.closest('[data-jump-entry]');
        if (entryBtn) {
          const entryId = entryBtn.dataset.jumpEntry;
          const rowIndex = Number(entryBtn.dataset.rowIndex);
          closeDialog({ restoreFocus: false });
          openEntryDetail(entryId, {
            tab: 'table',
            highlightRow: Number.isInteger(rowIndex) ? rowIndex : null,
          });
        }
      });

      body.append(form);
      ui.search = { query: '', caseSensitive: false };
      runSearch();
    },
  });
}

function focusMessage(messageId) {
  const node = document.getElementById(`msg-${messageId}`);
  if (!node) {
    showToast('Pesan tidak ditemukan di timeline room ini.', 'error');
    return;
  }
  node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  node.classList.remove('message--highlight');
  // Paksa reflow agar animasi sorotan dapat diputar ulang.
  void node.offsetWidth;
  node.classList.add('message--highlight');
  window.setTimeout(() => node.classList.remove('message--highlight'), 1900);
}

// ---------------------------------------------------------------------------
// Handler aksi
// ---------------------------------------------------------------------------

function resetComposer({ keepText = false } = {}) {
  ui.pendingFile = null;
  if (!keepText) ui.els.messageInput.value = '';
  ui.els.fileInput.value = '';
  renderFileChip();
  if (!ui.els.messageInput.disabled) ui.els.messageInput.focus({ preventScroll: true });
}

function fillSampleData() {
  if (!activeRoom()) return;
  ui.pendingFile = null;
  ui.els.fileInput.value = '';
  renderFileChip();
  ui.els.messageInput.value = SAMPLE_DATA;
  ui.els.messageInput.focus({ preventScroll: true });
  showToast('Contoh data diisi di kotak pesan. Klik Kirim untuk memproses.', 'info');
}

async function handleFilePicked(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) {
    showToast('File terlalu besar (maksimal 8 MB). Pecah file menjadi beberapa bagian.', 'error');
    ui.els.fileInput.value = '';
    return;
  }
  try {
    const text = await file.text();
    if (typeof text !== 'string' || text.trim() === '') {
      showToast(`File "${file.name}" kosong atau tidak berisi teks yang dapat dibaca.`, 'error');
      ui.els.fileInput.value = '';
      return;
    }
    ui.pendingFile = { name: file.name, size: file.size, text };
    renderFileChip();
    ui.els.messageInput.focus({ preventScroll: true });
  } catch (error) {
    ui.els.fileInput.value = '';
    showToast(`Gagal membaca file: ${describeError(error)}`, 'error');
  }
}

function handleIngest() {
  const room = activeRoom();
  if (!room) {
    showToast('Buat room terlebih dahulu untuk mengirim data.', 'error');
    return;
  }
  let input;
  const typedText = ui.els.messageInput.value;
  const fromFile = Boolean(ui.pendingFile);
  if (ui.pendingFile) {
    input = { text: ui.pendingFile.text, fileName: ui.pendingFile.name, source: 'file' };
  } else {
    if (typedText.trim() === '') {
      showToast('Tulis data atau unggah file terlebih dahulu.', 'error');
      ui.els.messageInput.focus();
      return;
    }
    input = { text: typedText, fileName: null, source: 'text' };
  }

  try {
    const result = ingestData(ui.state, { ...input, at: new Date().toISOString() });
    const note = [];
    if (result.autoStarted) note.push(`Sesi ${result.session.code} dimulai otomatis.`);
    // File yang sedang menunggu dikirim lebih dulu; teks yang terlanjur diketik tidak dibuang.
    const keepTypedText = fromFile && typedText.trim() !== '';
    if (result.reportMessage) {
      const issueCount = result.parsed?.issues?.length ?? 0;
      note.push(`Data berisi ${issueCount} masalah dan belum diproses — tinjau laporan lalu pilih tindakan.`);
      commit(result.state, { scroll: true });
      resetComposer({ keepText: keepTypedText });
      if (keepTypedText) note.push('Teks di kotak pesan belum dikirim — klik Kirim lagi untuk mengirimnya.');
      showToast(note.join(' '), 'info');
    } else {
      note.push('Data diproses. Review & visualisasi dikirim ke chat.');
      commit(result.state, { scroll: true });
      resetComposer({ keepText: keepTypedText });
      if (keepTypedText) note.push('Teks di kotak pesan belum dikirim — klik Kirim lagi untuk mengirimnya.');
      showToast(note.join(' '), 'success');
    }
  } catch (error) {
    showToast(describeError(error), 'error');
  }
}

function handleRoomSelect(roomId) {
  if (!roomId || roomId === ui.state.activeRoomId) return;
  try {
    const next = selectRoomInState(ui.state, roomId);
    ui.pendingFile = null;
    ui.els.fileInput.value = '';
    commit(next);
    // Room tanpa pesan dimulai dari atas (empty state), room berisi langsung ke pesan terbaru.
    if ((activeRoom()?.messages?.length ?? 0) === 0) ui.els.messageList.scrollTop = 0;
    else scrollToBottom();
  } catch (error) {
    showToast(describeError(error), 'error');
  }
}

function handleStartSession() {
  const room = activeRoom();
  if (!room) {
    showToast('Buat room terlebih dahulu.', 'error');
    return;
  }
  try {
    const result = startSessionInState(ui.state, { at: new Date().toISOString() });
    commit(result.state, { scroll: true, toastMessage: `Sesi ${result.session.code} dimulai.` });
    if (!ui.els.messageInput.disabled) ui.els.messageInput.focus({ preventScroll: true });
  } catch (error) {
    showToast(describeError(error), 'error');
  }
}

function handleQuickReview() {
  if (!activeRoom()) return;
  try {
    const result = reviewScopeInState(ui.state, { at: new Date().toISOString() });
    commit(result.state, {
      scroll: true,
      toastMessage: `${result.snapshot.title} dikirim ke chat.`,
    });
  } catch (error) {
    showToast(describeError(error), error?.code === 'NO_SESSIONS' ? 'info' : 'error');
  }
}

function handleEntryAction(entryId, action) {
  const room = activeRoom();
  if (!room) return;
  if (action === 'review_issues') {
    openEntryDetail(entryId, { tab: 'issues' });
    return;
  }
  try {
    const result = applyEntryAction(ui.state, {
      entryId,
      action,
      at: new Date().toISOString(),
    });
    if (action === 'cancel') {
      commit(result.state, {
        scroll: true,
        toastMessage: 'Pemrosesan dibatalkan. Data asli tetap tersimpan apa adanya.',
        toastType: 'info',
      });
    } else if (action === 'process_valid_only') {
      const validCount = result.snapshot?.processedRowCount ?? result.snapshot?.review?.rowCount ?? 0;
      const original = result.snapshot?.originalRowCount ?? 0;
      commit(result.state, {
        scroll: true,
        toastMessage: `${validCount} dari ${original} baris valid diproses. Data bermasalah tetap tersimpan.`,
      });
    } else {
      commit(result.state, {
        scroll: true,
        toastMessage: 'Data diproses. Review & visualisasi dikirim ke chat.',
      });
    }
  } catch (error) {
    showToast(describeError(error), 'error');
  }
}

function handleSessionSummary(sessionId) {
  const room = activeRoom();
  const session = room?.sessions?.find((item) => item.sessionId === sessionId);
  if (!session) {
    showToast('Sesi tidak ditemukan di room ini.', 'error');
    return;
  }
  if (!isPlainObject(session.summarySnapshot) || !isSnapshotPayload(session.summarySnapshot)) {
    showToast(`Sesi ${session.code} tidak memiliki rangkuman tersimpan.`, 'info');
    return;
  }
  openSnapshotDetail(session.summarySnapshot, { messageId: null });
}

// ---------------------------------------------------------------------------
// EasyTouch
// ---------------------------------------------------------------------------

function setEasyTouchOpen(open) {
  ui.easytouchOpen = Boolean(open);
  ui.els.easytouchMenu.hidden = !ui.easytouchOpen;
  ui.els.easytouch.classList.toggle('is-open', ui.easytouchOpen);
  ui.els.easytouchToggle.setAttribute('aria-expanded', String(ui.easytouchOpen));
  ui.els.easytouchToggle.setAttribute(
    'aria-label',
    ui.easytouchOpen ? 'Tutup menu aksi cepat' : 'Buka menu aksi cepat'
  );
}

function handleEasyTouchAction(action) {
  setEasyTouchOpen(false);
  ui.els.easytouchToggle.focus({ preventScroll: true });
  const room = activeRoom();
  const hasActive = Boolean(room?.sessions?.some((session) => session.status === 'active'));
  switch (action) {
    case 'toggle-session':
      if (hasActive) openEndSessionConfirm();
      else handleStartSession();
      break;
    case 'search':
      openSearchDialog();
      break;
    case 'review':
      handleQuickReview();
      break;
    case 'viz':
      openVizDialog();
      break;
    case 'range':
      openRangeDialog();
      break;
    case 'download':
      openDownloadDialog();
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Inisialisasi & event global
// ---------------------------------------------------------------------------

function initElements() {
  const need = (id) => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`Elemen #${id} tidak ditemukan di halaman.`);
    return node;
  };
  ui.els = {
    newRoomBtn: need('new-room-btn'),
    roomList: need('room-list'),
    activeSessionCard: need('active-session-card'),
    sessionCount: need('session-count'),
    startSessionBtn: need('start-session-btn'),
    endSessionBtn: need('end-session-btn'),
    sessionList: need('session-list'),
    roomTopic: need('room-topic'),
    roomTitle: need('room-title'),
    roomSubtitle: need('room-subtitle'),
    openSearchBtn: need('open-search-btn'),
    quickReviewBtn: need('quick-review-btn'),
    quickVizBtn: need('quick-viz-btn'),
    storageBanner: need('storage-banner'),
    messageList: need('message-list'),
    composer: need('composer'),
    fileInput: need('file-input'),
    fileChip: need('file-chip'),
    messageInput: need('message-input'),
    sendBtn: need('send-btn'),
    easytouch: need('easytouch'),
    easytouchMenu: need('easytouch-menu'),
    easytouchToggle: need('easytouch-toggle'),
    etSessionIcon: need('et-session-icon'),
    etSessionLabel: need('et-session-label'),
    etSessionHint: need('et-session-hint'),
    detailModal: need('detail-modal'),
    detailEyebrow: need('detail-eyebrow'),
    detailTitle: need('detail-title'),
    detailSubtitle: need('detail-subtitle'),
    detailTabs: need('detail-tabs'),
    detailBody: need('detail-body'),
    detailFooter: need('detail-footer'),
    dialogModal: need('dialog-modal'),
    dialogTitle: need('dialog-title'),
    dialogSubtitle: need('dialog-subtitle'),
    dialogBody: need('dialog-body'),
    toastContainer: need('toast-container'),
  };
}

function bindEvents() {
  const { els } = ui;

  // Sidebar
  els.newRoomBtn.addEventListener('click', openRoomDialog);
  els.roomList.addEventListener('click', (event) => {
    const selectBtn = event.target.closest('[data-select-room]');
    if (selectBtn) {
      handleRoomSelect(selectBtn.dataset.selectRoom);
      return;
    }
    const deleteBtn = event.target.closest('[data-delete-room]');
    if (deleteBtn) openDeleteRoomConfirm(deleteBtn.dataset.deleteRoom);
  });
  els.startSessionBtn.addEventListener('click', handleStartSession);
  els.endSessionBtn.addEventListener('click', openEndSessionConfirm);
  els.sessionList.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-session-summary]');
    if (btn) handleSessionSummary(btn.dataset.sessionSummary);
  });

  // Header
  els.openSearchBtn.addEventListener('click', () => openSearchDialog());
  els.quickReviewBtn.addEventListener('click', handleQuickReview);
  els.quickVizBtn.addEventListener('click', openVizDialog);

  // Composer
  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    handleIngest();
  });
  els.messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!els.sendBtn.disabled) els.composer.requestSubmit();
    }
  });
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files?.[0] ?? null;
    if (file) handleFilePicked(file);
  });
  els.fileChip.addEventListener('click', (event) => {
    if (!event.target.closest('[data-remove-file]')) return;
    ui.pendingFile = null;
    els.fileInput.value = '';
    renderFileChip();
    els.messageInput.focus({ preventScroll: true });
  });
  const filePick = document.querySelector('.file-pick');
  if (filePick) {
    filePick.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!els.fileInput.disabled) els.fileInput.click();
    });
  }

  // Timeline pesan
  els.messageList.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('[data-entry-action]');
    if (actionBtn) {
      handleEntryAction(actionBtn.dataset.entryId, actionBtn.dataset.entryAction);
      return;
    }
    const entryBtn = event.target.closest('[data-open-entry]');
    if (entryBtn) {
      openEntryDetail(entryBtn.dataset.openEntry, { tab: entryBtn.dataset.entryTab || 'table' });
      return;
    }
    const msgBtn = event.target.closest('[data-open-message]');
    if (msgBtn) {
      const room = activeRoom();
      const message = room ? findMessage(room, msgBtn.dataset.openMessage) : null;
      if (message && isSnapshotPayload(message.payload)) {
        openSnapshotDetail(message.payload, { messageId: message.id });
      } else {
        showToast('Rangkuman tidak dapat dibuka karena datanya tidak lengkap.', 'error');
      }
      return;
    }
    const emptyBtn = event.target.closest('[data-empty-action]');
    if (emptyBtn) {
      const action = emptyBtn.dataset.emptyAction;
      if (action === 'new-room') openRoomDialog();
      else if (action === 'start-session') handleStartSession();
      else if (action === 'fill-sample') fillSampleData();
    }
  });

  // Detail modal
  els.detailModal.addEventListener('click', (event) => {
    if (event.target === els.detailModal) {
      closeDetail();
      return;
    }
    if (event.target.closest('[data-close-modal="detail"]')) closeDetail();
  });
  els.detailTabs.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-detail-tab]');
    if (!tab || !ui.detail) return;
    selectDetailTab(tab.dataset.detailTab);
  });
  els.detailTabs.addEventListener('keydown', (event) => {
    if (!ui.detail || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return;
    const tabs = ui.detail.tabs;
    const index = tabs.findIndex((item) => item.id === ui.detail.activeTab);
    if (index === -1) return;
    event.preventDefault();
    const nextIndex = event.key === 'ArrowRight' ? (index + 1) % tabs.length : (index - 1 + tabs.length) % tabs.length;
    selectDetailTab(tabs[nextIndex].id);
    const active = els.detailTabs.querySelector('[aria-selected="true"]');
    if (active) active.focus({ preventScroll: true });
  });
  els.detailFooter.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-detail-download]');
    if (btn) handleDetailDownload(btn.dataset.detailDownload);
  });

  // Dialog serbaguna
  els.dialogModal.addEventListener('click', (event) => {
    if (event.target === els.dialogModal) {
      closeDialog();
      return;
    }
    if (event.target.closest('[data-close-modal="dialog"]') || event.target.closest('[data-dialog-cancel]')) {
      closeDialog();
      return;
    }
    const entryBtn = event.target.closest('[data-download-entry]');
    if (entryBtn) {
      performEntryDownload(entryBtn.dataset.downloadEntry, {
        validOnly: entryBtn.dataset.valid === 'true',
      });
      return;
    }
    const summaryBtn = event.target.closest('[data-download-summary]');
    if (summaryBtn) {
      const room = activeRoom();
      if (!room) return;
      try {
        const snapshot = buildRoomSummary(room, 'all');
        performSnapshotDownload(snapshot, summaryBtn.dataset.downloadSummary === 'json' ? 'json' : 'md');
      } catch (error) {
        const errorEl = els.dialogBody.querySelector('.form-error');
        if (errorEl) showFormError(errorEl, describeError(error));
        else showToast(describeError(error), 'error');
      }
    }
  });

  // EasyTouch
  els.easytouchToggle.addEventListener('click', (event) => {
    event.stopPropagation();
    setEasyTouchOpen(!ui.easytouchOpen);
  });
  els.easytouchMenu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-easytouch]');
    if (item) handleEasyTouchAction(item.dataset.easytouch);
  });
  document.addEventListener('click', (event) => {
    if (ui.easytouchOpen && !event.target.closest('#easytouch')) setEasyTouchOpen(false);
  });

  // Escape menutup lapisan teratas
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (ui.dialog) {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (ui.detail) {
      event.preventDefault();
      closeDetail();
      return;
    }
    if (ui.easytouchOpen) {
      event.preventDefault();
      setEasyTouchOpen(false);
      els.easytouchToggle.focus({ preventScroll: true });
    }
  });
}

function selectDetailTab(tabId) {
  if (!ui.detail || !ui.detail.tabs.some((tab) => tab.id === tabId)) return;
  ui.detail.activeTab = tabId;
  renderDetail();
}

/** Titik masuk aplikasi; dipanggil otomatis di browser dan aman dipanggil manual. */
export function initApp() {
  initElements();
  const storage = createStorage();
  const boot = bootstrapState(storage, { now: new Date().toISOString() });
  ui.storage = storage;
  ui.state = boot.state;
  const warnings = Array.isArray(boot.loaded?.warnings) ? boot.loaded.warnings : [];
  if (warnings.length > 0) showStorageBanner(warnings);
  bindEvents();
  renderAll();
  scrollToBottom();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp, { once: true });
  } else {
    initApp();
  }
}
