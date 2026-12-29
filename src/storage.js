/**
 * storage.js — Persistensi localStorage yang tahan data kosong/korup, pencarian
 * riwayat pesan room, serta ekspor & unduh file (CSV, Markdown, JSON).
 *
 * Backend penyimpanan dapat di-inject (mis. untuk pengujian); bila tidak,
 * modul memakai `globalThis.localStorage` dan menurun dengan aman saat tidak
 * tersedia. Tidak ada fungsi di sini yang melempar error karena storage rusak.
 *
 * Fase 3 — lihat SPEC.md §3.3, §3.7 dan REQ.md NFR-03.
 */

import { formatNumberId } from './analyzer-viz.js';

export const STORAGE_KEY = 'data-sandbox-chat:v1';
export const STORAGE_VERSION = 1;

/** Error terstruktur dari storage/ekspor; `code` stabil untuk dipakai UI/tes. */
export class StorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new StorageError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function errorMessage(error) {
  return error && typeof error.message === 'string' && error.message !== ''
    ? error.message
    : String(error);
}

// ---------------------------------------------------------------------------
// State awal & sanitasi
// ---------------------------------------------------------------------------

/** State kosong yang valid untuk disimpan di localStorage. */
export function createInitialState() {
  return { version: STORAGE_VERSION, rooms: [], activeRoomId: null };
}

/**
 * Membersihkan state mentah hasil JSON.parse agar aman dipakai aplikasi.
 * Bagian yang rusak dilewati/diperbaiki dan dicatat di `warnings`; fungsi ini
 * tidak pernah melempar error.
 *
 * @param {unknown} raw
 * @returns {{ state: { version: number, rooms: object[], activeRoomId: string|null }, warnings: string[] }}
 */
export function sanitizeState(raw) {
  const warnings = [];
  if (!isPlainObject(raw)) {
    warnings.push('Data tersimpan bukan objek state yang valid.');
    return { state: createInitialState(), warnings };
  }
  if (raw.version !== undefined && raw.version !== STORAGE_VERSION) {
    warnings.push(
      `Versi data ${String(raw.version)} tidak dikenal; data dibaca sebagai versi ${STORAGE_VERSION}.`
    );
  }
  if (!Array.isArray(raw.rooms)) {
    warnings.push('Daftar room tidak ditemukan atau rusak; memulai dengan data kosong.');
    return { state: createInitialState(), warnings };
  }

  const rooms = [];
  const seenRoomIds = new Set();

  raw.rooms.forEach((rawRoom, roomIndex) => {
    if (
      !isPlainObject(rawRoom) ||
      typeof rawRoom.id !== 'string' ||
      rawRoom.id.trim() === '' ||
      typeof rawRoom.title !== 'string'
    ) {
      warnings.push(`Room ke-${roomIndex + 1} rusak dan dilewati.`);
      return;
    }
    if (seenRoomIds.has(rawRoom.id)) {
      warnings.push(`Room dengan id "${rawRoom.id}" muncul lebih dari sekali; duplikat dilewati.`);
      return;
    }
    seenRoomIds.add(rawRoom.id);
    const roomLabel = rawRoom.title || rawRoom.id;

    const sessions = [];
    const seenSessionIds = new Set();
    if (Array.isArray(rawRoom.sessions)) {
      rawRoom.sessions.forEach((rawSession, sessionIndex) => {
        if (
          !isPlainObject(rawSession) ||
          typeof rawSession.sessionId !== 'string' ||
          rawSession.sessionId === '' ||
          typeof rawSession.code !== 'string' ||
          rawSession.code === ''
        ) {
          warnings.push(`Sesi ke-${sessionIndex + 1} di room "${roomLabel}" rusak dan dilewati.`);
          return;
        }
        if (seenSessionIds.has(rawSession.sessionId)) {
          warnings.push(
            `Sesi dengan id "${rawSession.sessionId}" di room "${roomLabel}" ganda; duplikat dilewati.`
          );
          return;
        }
        seenSessionIds.add(rawSession.sessionId);

        const statusValid = rawSession.status === 'active' || rawSession.status === 'closed';
        if (!statusValid) {
          warnings.push(
            `Status sesi "${rawSession.code}" di room "${roomLabel}" tidak dikenal; dianggap "closed".`
          );
        }
        if (!Array.isArray(rawSession.entries)) {
          warnings.push(
            `Daftar entri sesi "${rawSession.code}" di room "${roomLabel}" rusak; dianggap kosong.`
          );
        }
        if (
          rawSession.summarySnapshot !== null &&
          rawSession.summarySnapshot !== undefined &&
          !isPlainObject(rawSession.summarySnapshot)
        ) {
          warnings.push(
            `Ringkasan sesi "${rawSession.code}" di room "${roomLabel}" rusak; dikosongkan.`
          );
        }

        sessions.push({
          sessionId: rawSession.sessionId,
          code: rawSession.code,
          roomId: typeof rawSession.roomId === 'string' ? rawSession.roomId : rawRoom.id,
          status: statusValid ? rawSession.status : 'closed',
          startedAt: typeof rawSession.startedAt === 'string' ? rawSession.startedAt : null,
          endedAt: typeof rawSession.endedAt === 'string' ? rawSession.endedAt : null,
          entries: Array.isArray(rawSession.entries) ? rawSession.entries : [],
          summarySnapshot: isPlainObject(rawSession.summarySnapshot)
            ? rawSession.summarySnapshot
            : null,
        });
      });
    } else {
      warnings.push(`Daftar sesi room "${roomLabel}" rusak; dianggap kosong.`);
    }

    let messages = [];
    if (Array.isArray(rawRoom.messages)) {
      messages = rawRoom.messages.filter(isPlainObject);
    } else {
      warnings.push(`Daftar pesan room "${roomLabel}" rusak; dianggap kosong.`);
    }

    const room = {
      id: rawRoom.id,
      title: rawRoom.title,
      topicType:
        typeof rawRoom.topicType === 'string' && rawRoom.topicType.trim() !== ''
          ? rawRoom.topicType
          : 'custom',
      sessions,
      messages,
      createdAt: typeof rawRoom.createdAt === 'string' ? rawRoom.createdAt : null,
    };
    if (Number.isSafeInteger(rawRoom.nextSessionNumber) && rawRoom.nextSessionNumber >= 1) {
      room.nextSessionNumber = rawRoom.nextSessionNumber;
    }
    rooms.push(room);
  });

  let activeRoomId = typeof raw.activeRoomId === 'string' ? raw.activeRoomId : null;
  if (activeRoomId !== null && !rooms.some((room) => room.id === activeRoomId)) {
    warnings.push('Room aktif yang tersimpan tidak ditemukan; pilihan room direset.');
    activeRoomId = null;
  }

  return {
    state: { version: STORAGE_VERSION, rooms, activeRoomId },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Persistensi
// ---------------------------------------------------------------------------

function resolveBackend(backend) {
  if (backend !== undefined) return backend;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function isUsableBackend(store) {
  return (
    store !== null &&
    store !== undefined &&
    typeof store.getItem === 'function' &&
    typeof store.setItem === 'function' &&
    typeof store.removeItem === 'function'
  );
}

/**
 * Membuat objek penyimpanan dengan backend yang dapat di-inject.
 *
 * @param {{ backend?: Storage | null, key?: string }} [options]
 * @returns {{ key: string, load: () => { state: object, status: 'ok'|'empty'|'repaired'|'corrupt'|'unavailable', warnings: string[] }, save: (state: object) => { ok: boolean, error: string|null }, clear: () => { ok: boolean, error: string|null } }}
 */
export function createStorage({ backend, key = STORAGE_KEY } = {}) {
  const storageKey = typeof key === 'string' && key.trim() !== '' ? key : STORAGE_KEY;
  const getBackend = () => {
    const store = resolveBackend(backend);
    return isUsableBackend(store) ? store : null;
  };

  return {
    key: storageKey,

    load() {
      const store = getBackend();
      if (!store) {
        return {
          state: createInitialState(),
          status: 'unavailable',
          warnings: [
            'Penyimpanan lokal tidak tersedia; data hanya akan tersimpan sementara di memori.',
          ],
        };
      }

      let raw;
      try {
        raw = store.getItem(storageKey);
      } catch (error) {
        return {
          state: createInitialState(),
          status: 'unavailable',
          warnings: [`Penyimpanan lokal tidak dapat dibaca: ${errorMessage(error)}`],
        };
      }
      if (raw === null || raw === undefined) {
        return { state: createInitialState(), status: 'empty', warnings: [] };
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return {
          state: createInitialState(),
          status: 'corrupt',
          warnings: ['Data tersimpan rusak dan tidak dapat dibaca; memulai dengan data kosong.'],
        };
      }
      if (!isPlainObject(parsed)) {
        return {
          state: createInitialState(),
          status: 'corrupt',
          warnings: ['Struktur data tersimpan tidak dikenali; memulai dengan data kosong.'],
        };
      }

      const { state, warnings } = sanitizeState(parsed);
      return { state, status: warnings.length > 0 ? 'repaired' : 'ok', warnings };
    },

    save(state) {
      if (!isPlainObject(state) || !Array.isArray(state.rooms)) {
        return {
          ok: false,
          error: 'Data yang akan disimpan tidak valid: objek state dengan daftar "rooms" diperlukan.',
        };
      }
      const store = getBackend();
      if (!store) {
        return {
          ok: false,
          error: 'Penyimpanan lokal tidak tersedia; data tidak dapat disimpan permanen.',
        };
      }
      try {
        store.setItem(storageKey, JSON.stringify(state));
        return { ok: true, error: null };
      } catch (error) {
        return {
          ok: false,
          error: `Gagal menyimpan data ke penyimpanan lokal: ${errorMessage(error)}`,
        };
      }
    },

    clear() {
      const store = getBackend();
      if (!store) return { ok: false, error: 'Penyimpanan lokal tidak tersedia.' };
      try {
        store.removeItem(storageKey);
        return { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: `Gagal menghapus data tersimpan: ${errorMessage(error)}` };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Pencarian riwayat pesan (ChatMessage)
// ---------------------------------------------------------------------------

function containsText(haystack, needle, caseSensitive) {
  const left = caseSensitive ? haystack : haystack.toLowerCase();
  return left.includes(needle);
}

/**
 * Mencari pesan room berdasarkan kata kunci (isi pesan dan/atau payload) serta
 * filter opsional. Bila kata kunci kosong tetapi ada filter, pesan yang cocok
 * dengan filter dikembalikan dengan `matchedIn: []`.
 *
 * @param {object[]} messages Daftar ChatMessage.
 * @param {string} [query='']
 * @param {{ caseSensitive?: boolean, kinds?: string[], sender?: string, sessionCode?: string|null, includePayload?: boolean }} [options]
 * @returns {Array<{ message: object, matchedIn: Array<'content'|'payload'> }>}
 */
export function searchMessages(
  messages,
  query = '',
  { caseSensitive = false, kinds, sender, sessionCode, includePayload = true } = {}
) {
  if (!Array.isArray(messages)) fail('INVALID_DATA', 'Daftar pesan harus berupa array.');
  if (typeof query !== 'string') fail('INVALID_QUERY', 'Kata kunci pencarian harus berupa teks.');
  if (kinds !== undefined && !Array.isArray(kinds)) {
    fail('INVALID_QUERY', 'Filter kinds harus berupa array, misalnya ["summary_viz"].');
  }

  const needleRaw = query.trim();
  const hasKinds = Array.isArray(kinds) && kinds.length > 0;
  const hasFilter = hasKinds || sender !== undefined || sessionCode !== undefined;
  if (needleRaw === '' && !hasFilter) return [];

  const needle = caseSensitive ? needleRaw : needleRaw.toLowerCase();
  const wantedSession =
    typeof sessionCode === 'string' ? sessionCode.trim().toUpperCase() : sessionCode;

  const results = [];
  for (const message of messages) {
    if (!isPlainObject(message)) continue;
    if (hasKinds && !kinds.includes(message.kind)) continue;
    if (sender !== undefined && message.sender !== sender) continue;
    if (sessionCode !== undefined) {
      const messageCode =
        typeof message.sessionCode === 'string' ? message.sessionCode.trim().toUpperCase() : null;
      if (messageCode !== wantedSession) continue;
    }

    const matchedIn = [];
    if (needleRaw !== '') {
      const content = typeof message.content === 'string' ? message.content : '';
      const contentHit = content !== '' && containsText(content, needle, caseSensitive);

      let payloadHit = false;
      if (includePayload && message.payload !== null && message.payload !== undefined) {
        let payloadText;
        try {
          payloadText =
            typeof message.payload === 'string' ? message.payload : JSON.stringify(message.payload);
        } catch {
          payloadText = '';
        }
        payloadHit = payloadText !== '' && containsText(payloadText, needle, caseSensitive);
      }

      if (!contentHit && !payloadHit) continue;
      if (contentHit) matchedIn.push('content');
      if (payloadHit) matchedIn.push('payload');
    }
    results.push({ message, matchedIn });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Ekspor: CSV, Markdown, JSON
// ---------------------------------------------------------------------------

function encodeCsvField(value, delimiter) {
  let text;
  if (value === null || value === undefined) text = '';
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);

  if (
    text.includes('"') ||
    text.includes(delimiter) ||
    text.includes('\n') ||
    text.includes('\r')
  ) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Mengubah baris data menjadi teks CSV (RFC 4180-style quoting) dengan baris
 * header dari `columns`. Menerima baris hasil parseInput ({ values }) maupun
 * objek/array biasa.
 *
 * @param {Array<object|unknown[]>} rows
 * @param {string[]} columns
 * @param {{ delimiter?: string }} [options]
 * @returns {string}
 */
export function rowsToCsv(rows, columns, { delimiter = ',' } = {}) {
  if (!Array.isArray(rows)) fail('INVALID_EXPORT', 'Baris yang akan diekspor harus berupa array.');
  if (!Array.isArray(columns) || columns.length === 0 || columns.some((column) => typeof column !== 'string')) {
    fail('INVALID_EXPORT', 'Daftar kolom ekspor harus berupa array nama kolom.');
  }
  if (typeof delimiter !== 'string' || delimiter.length !== 1 || delimiter === '"' || delimiter === '\n' || delimiter === '\r') {
    fail('INVALID_EXPORT', 'Delimiter CSV harus satu karakter dan bukan tanda kutip atau baris baru.');
  }

  const lines = [columns.map((column) => encodeCsvField(column, delimiter)).join(delimiter)];
  for (const row of rows) {
    const cells = columns.map((column, columnIndex) => {
      let value;
      if (row === null || row === undefined) value = '';
      else if (Array.isArray(row)) value = row[columnIndex];
      else if (isPlainObject(row.values)) value = hasOwn(row.values, column) ? row.values[column] : '';
      else if (isPlainObject(row)) value = hasOwn(row, column) ? row[column] : '';
      else value = '';
      return encodeCsvField(value, delimiter);
    });
    lines.push(cells.join(delimiter));
  }
  return lines.join('\n');
}

/** Mengekspor snapshot ringkasan ke JSON yang mudah dibaca (pretty-printed). */
export function snapshotToJson(snapshot) {
  if (!isPlainObject(snapshot)) {
    fail('INVALID_EXPORT', 'Ringkasan sesi tidak valid untuk diekspor ke JSON.');
  }
  return JSON.stringify(snapshot, null, 2);
}

function escapePipe(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function columnStatText(column) {
  if (column.type === 'number' && column.validCount > 0) {
    const outlierText =
      column.outliers.length > 0 ? `, ${column.outliers.length} nilai menonjol` : '';
    return (
      `rata-rata ${formatNumberId(column.mean)}, median ${formatNumberId(column.median)}, ` +
      `rentang ${formatNumberId(column.min)}–${formatNumberId(column.max)}${outlierText}`
    );
  }
  if (column.type === 'text' && column.topValues.length > 0) {
    const top = column.topValues[0];
    return `${column.uniqueCount} nilai unik; tersering "${top.value}" (${top.count} kali)`;
  }
  return '-';
}

/**
 * Mengubah snapshot rangkuman (hasil analyzer-viz) menjadi laporan Markdown.
 * @param {object} snapshot
 * @returns {string}
 */
export function snapshotToMarkdown(snapshot) {
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.review) || !Array.isArray(snapshot.charts)) {
    fail('INVALID_EXPORT', 'Ringkasan sesi tidak valid untuk diekspor ke Markdown.');
  }
  const { review, charts } = snapshot;
  const lines = [];

  lines.push(`# ${snapshot.title ?? 'Rangkuman Sesi'}`, '');

  if (Array.isArray(snapshot.sessionCodes) && snapshot.sessionCodes.length > 0) {
    lines.push(`- Kode sesi: ${snapshot.sessionCodes.join(', ')}`);
  }
  if (typeof snapshot.generatedAt === 'string') lines.push(`- Dibuat: ${snapshot.generatedAt}`);
  lines.push(
    `- Data: ${snapshot.entryCount ?? 0} entri, ${review.rowCount} baris, ${review.columnCount} kolom`
  );
  const completenessPercent = Math.round((review.completeness ?? 0) * 100);
  lines.push(
    `- Kelengkapan: ${completenessPercent}% (${review.filledCells ?? 0} dari ${review.totalCells ?? 0} sel terisi)`,
    ''
  );

  lines.push('## Interpretasi', '', review.interpretation ?? 'Belum ada interpretasi.', '');

  lines.push('## Ringkasan Kolom', '');
  lines.push('| Kolom | Tipe | Terisi | Kosong | Statistik |', '| --- | --- | ---: | ---: | --- |');
  for (const column of Array.isArray(review.columns) ? review.columns : []) {
    lines.push(
      `| ${escapePipe(column.name)} | ${column.type === 'number' ? 'numerik' : 'teks'} | ${column.filled} | ${column.empty} | ${escapePipe(columnStatText(column))} |`
    );
  }
  lines.push('');

  lines.push('## Visualisasi', '');
  if (charts.length === 0) {
    lines.push('Tidak ada diagram untuk data ini.', '');
  } else {
    for (const chart of charts) {
      lines.push(`### ${chart.title}`, '');
      const labels = Array.isArray(chart.labels) ? chart.labels : [];
      const values = Array.isArray(chart.values) ? chart.values : [];
      const unit = chart.unit ? ` ${chart.unit}` : '';
      labels.forEach((label, index) => {
        lines.push(`- ${label}: ${formatNumberId(values[index] ?? 0)}${unit}`);
      });
      lines.push('');
    }
  }

  lines.push('## Masalah Data', '');
  if (!review.issues || !review.issues.total) {
    lines.push('Tidak ditemukan masalah data.', '');
  } else {
    lines.push(`${review.issues.total} masalah data ditemukan.`, '');
    for (const [type, count] of Object.entries(review.issues.byType ?? {})) {
      if (count > 0) lines.push(`- ${type}: ${count}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Unduh file (browser)
// ---------------------------------------------------------------------------

/** Membersihkan nama file dari karakter yang tidak aman untuk sistem berkas. */
export function normalizeFileName(fileName, fallback = 'unduhan.txt') {
  const base = typeof fileName === 'string' ? fileName.trim() : '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^\.+/, '')
    .trim();
  return cleaned === '' ? fallback : cleaned;
}

/**
 * Memicu unduhan file teks di browser melalui Blob + anchor sementara.
 * `document`/`urlApi`/`blobFactory` dapat di-inject untuk pengujian.
 *
 * @param {string} fileName
 * @param {string} content
 * @param {{ mimeType?: string, document?: Document, urlApi?: typeof URL, blobFactory?: (content: string, mimeType: string) => Blob }} [options]
 * @returns {{ fileName: string, mimeType: string, size: number }}
 */
export function downloadTextFile(
  fileName,
  content,
  { mimeType = 'text/plain;charset=utf-8', document: doc, urlApi, blobFactory } = {}
) {
  if (typeof content !== 'string') {
    fail('INVALID_EXPORT', 'Isi file yang akan diunduh harus berupa teks.');
  }
  const docRef = doc !== undefined ? doc : globalThis.document;
  const urlRef = urlApi !== undefined ? urlApi : globalThis.URL;
  if (!docRef || typeof docRef.createElement !== 'function' || !docRef.body || typeof docRef.body.appendChild !== 'function') {
    fail('DOWNLOAD_UNAVAILABLE', 'Fitur unduh hanya tersedia di browser (dokumen DOM tidak ditemukan).');
  }
  if (!urlRef || typeof urlRef.createObjectURL !== 'function' || typeof urlRef.revokeObjectURL !== 'function') {
    fail('DOWNLOAD_UNAVAILABLE', 'Fitur unduh tidak didukung lingkungan ini (URL.createObjectURL tidak tersedia).');
  }

  const finalName = normalizeFileName(fileName);
  const blob =
    typeof blobFactory === 'function'
      ? blobFactory(content, mimeType)
      : new Blob([content], { type: mimeType });
  const url = urlRef.createObjectURL(blob);
  const anchor = docRef.createElement('a');
  anchor.href = url;
  anchor.download = finalName;
  anchor.style.display = 'none';
  docRef.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    if (typeof anchor.remove === 'function') anchor.remove();
    else docRef.body.removeChild(anchor);
    urlRef.revokeObjectURL(url);
  }
  return {
    fileName: finalName,
    mimeType,
    size: typeof blob.size === 'number' ? blob.size : content.length,
  };
}
