/**
 * analyzer-viz.js — Rangkuman sesi, analisis lintas sesi/rentang, spesifikasi
 * diagram, dan renderer SVG murni (string, tanpa DOM).
 *
 * Modul ini murni: tidak menyentuh DOM maupun localStorage.
 *
 * Konvensi entri sesi yang dikenali (lihat `resolveEntryParsed`):
 * - { parsed: <hasil parseInput> }            (bentuk utama dari UI)
 * - { rawText: string, fileName?: string }    (diurai ulang via data-processor)
 * - string mentah                              (diurai ulang via data-processor)
 * - <hasil parseInput> langsung
 * Entri yang tidak dikenali dilewati dan dihitung di `skippedEntryCount`.
 *
 * Fase 3 — lihat SPEC.md §2.2, §3.4, §3.5.
 */

import { parseInput, reviewData } from './data-processor.js';
import {
  closeSession,
  normalizeSessionCode,
  parseSessionRange,
  selectSessions,
} from './session-engine.js';

const CHART_HEIGHT_DEFAULT = 200;
const CHART_WIDTH_DEFAULT = 360;
const BAR_COLOR = '#2563eb';
const DONUT_COLORS = ['#2563eb', '#e2e8f0', '#f59e0b', '#10b981', '#8b5cf6'];

/** Error terstruktur dari analyzer; `code` stabil untuk dipakai UI/tes. */
export class AnalyzerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AnalyzerError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new AnalyzerError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function round(value) {
  return Math.round(value * 100) / 100;
}

/** Format angka gaya Indonesia, mis. 1234.5 -> "1.234,5". Null/invalid -> "-". */
export function formatNumberId(value, maximumFractionDigits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits }).format(value);
}

// ---------------------------------------------------------------------------
// Penggabungan data dari entri & sesi
// ---------------------------------------------------------------------------

function isParseResult(value) {
  return (
    isPlainObject(value) &&
    Array.isArray(value.columns) &&
    Array.isArray(value.rows) &&
    Array.isArray(value.issues)
  );
}

function tryParse(rawText, fileName) {
  try {
    return parseInput(rawText, fileName ? { fileName } : undefined);
  } catch {
    return null;
  }
}

function resolveEntryParsed(entry) {
  if (typeof entry === 'string') return tryParse(entry);
  if (!isPlainObject(entry)) return null;
  if (isParseResult(entry.parsed)) return entry.parsed;
  if (isParseResult(entry)) return entry;
  if (typeof entry.rawText === 'string') {
    return tryParse(entry.rawText, typeof entry.fileName === 'string' ? entry.fileName : undefined);
  }
  if (typeof entry.text === 'string') return tryParse(entry.text);
  return null;
}

/**
 * Menggabungkan seluruh entri dari beberapa sesi menjadi satu tabel virtual
 * yang kompatibel dengan `reviewData` (data-processor).
 *
 * - Kolom = gabungan kolom seluruh entri sesuai urutan kemunculan pertama.
 * - Tipe kolom = "number" hanya bila semua entri yang memuat kolom itu
 *   menandainya numerik; selain itu "text".
 * - `rowIndex` pada baris & masalah data dikonversi ke indeks global;
 *   setiap baris/masalah diberi `sessionCode` dan `sessionId` asal.
 */
function mergeSessions(sessions) {
  const columns = [];
  const seenColumns = new Set();
  const typeVotes = new Map();
  const rows = [];
  const issues = [];
  let entryCount = 0;
  let skippedEntryCount = 0;

  for (const session of sessions) {
    const sessionCode = typeof session.code === 'string' ? session.code : null;
    const sessionId = typeof session.sessionId === 'string' ? session.sessionId : null;

    for (const entry of session.entries) {
      entryCount += 1;
      const parsed = resolveEntryParsed(entry);
      if (!parsed) {
        skippedEntryCount += 1;
        continue;
      }

      for (const column of parsed.columns) {
        if (!seenColumns.has(column)) {
          seenColumns.add(column);
          columns.push(column);
        }
        const vote = typeVotes.get(column) ?? { number: 0, text: 0 };
        if (parsed.columnTypes?.[column] === 'number') vote.number += 1;
        else vote.text += 1;
        typeVotes.set(column, vote);
      }

      const offset = rows.length;
      const localToGlobal = new Map();
      parsed.rows.forEach((row, index) => {
        const globalIndex = offset + index;
        localToGlobal.set(row.rowIndex, globalIndex);
        rows.push({
          rowIndex: globalIndex,
          raw: row.raw,
          values: isPlainObject(row.values) ? row.values : {},
          numbers: isPlainObject(row.numbers) ? row.numbers : {},
          sessionCode,
          sessionId,
          localRowIndex: row.rowIndex,
        });
      });

      for (const item of parsed.issues) {
        const mappedIndex =
          item.rowIndex !== null && item.rowIndex !== undefined && localToGlobal.has(item.rowIndex)
            ? localToGlobal.get(item.rowIndex)
            : null;
        issues.push({ ...item, rowIndex: mappedIndex, sessionCode });
      }
    }
  }

  const columnTypes = {};
  for (const column of columns) {
    const vote = typeVotes.get(column) ?? { number: 0, text: 0 };
    columnTypes[column] = vote.number > 0 && vote.text === 0 ? 'number' : 'text';
  }

  return {
    columns,
    columnTypes,
    rows,
    issues,
    totalRows: rows.length,
    entryCount,
    skippedEntryCount,
  };
}

// ---------------------------------------------------------------------------
// Spesifikasi diagram
// ---------------------------------------------------------------------------

function buildCharts(review, maxColumnCharts) {
  const limit =
    Number.isInteger(maxColumnCharts) && maxColumnCharts >= 0 ? maxColumnCharts : 4;
  const charts = [];

  if (review.totalCells > 0) {
    charts.push({
      id: 'chart-completeness',
      type: 'donut',
      title: 'Kelengkapan data',
      labels: ['Terisi', 'Kosong'],
      values: [review.filledCells, review.emptyCells],
      unit: 'sel',
      meta: { kind: 'completeness', percent: Math.round(review.completeness * 100) },
    });
  }

  let columnCharts = 0;
  for (const column of review.columns) {
    if (columnCharts >= limit) break;
    if (column.type === 'number' && column.validCount > 0 && column.histogram.length > 0) {
      charts.push({
        id: `chart-col-${columnCharts + 1}`,
        type: 'bar',
        title: `Distribusi "${column.name}"`,
        labels: column.histogram.map(
          (bucket) => `${formatNumberId(bucket.from)}–${formatNumberId(bucket.to)}`
        ),
        values: column.histogram.map((bucket) => bucket.count),
        unit: 'baris',
        meta: { kind: 'histogram', column: column.name },
      });
      columnCharts += 1;
    } else if (column.type === 'text' && column.uniqueCount > 1 && column.topValues.length > 0) {
      charts.push({
        id: `chart-col-${columnCharts + 1}`,
        type: 'bar',
        title: `Nilai tersering "${column.name}"`,
        labels: column.topValues.map((item) => item.value),
        values: column.topValues.map((item) => item.count),
        unit: 'baris',
        meta: { kind: 'top_values', column: column.name },
      });
      columnCharts += 1;
    }
  }
  return charts;
}

function titleForScope(scope, label, sessionCodes) {
  if (scope === 'all') return 'Rangkuman Semua Sesi';
  if (scope === 'range') return `Rangkuman Rentang Sesi ${label}`;
  if (scope === 'single' || scope === 'session') return `Rangkuman Sesi ${label}`;
  return `Rangkuman Lintas Sesi ${label || sessionCodes.join(', ')}`;
}

function buildSnapshot(sessions, { kind, scope, label, generatedAt, maxColumnCharts }) {
  const merged = mergeSessions(sessions);
  const review = reviewData(merged);
  const charts = buildCharts(review, maxColumnCharts);
  const sessionCodes = sessions
    .map((session) => session.code)
    .filter((code) => typeof code === 'string');

  return {
    kind,
    version: 1,
    scope,
    label,
    title: titleForScope(scope, label, sessionCodes),
    sessionCodes,
    generatedAt,
    entryCount: merged.entryCount,
    skippedEntryCount: merged.skippedEntryCount,
    rowCount: review.rowCount,
    columnCount: review.columnCount,
    review,
    charts,
  };
}

/**
 * Membuat snapshot rangkuman untuk satu sesi (aktif maupun tertutup).
 * Dipakai sebagai `summarySnapshot` saat sesi ditutup.
 *
 * @param {object} session Sesi dari session-engine (wajib punya array `entries`).
 * @param {{ generatedAt?: string, maxColumnCharts?: number }} [options]
 */
export function buildSessionSummary(
  session,
  { generatedAt = new Date().toISOString(), maxColumnCharts = 4 } = {}
) {
  if (!isPlainObject(session) || !Array.isArray(session.entries)) {
    fail('INVALID_SESSION', 'Data sesi tidak valid: objek sesi dengan daftar "entries" diperlukan.');
  }
  const code = typeof session.code === 'string' ? session.code : 'S-??';
  return buildSnapshot([session], {
    kind: 'session_summary',
    scope: 'session',
    label: code,
    generatedAt,
    maxColumnCharts,
  });
}

/**
 * Membuat snapshot rangkuman lintas sesi (gabungan beberapa sesi).
 *
 * @param {object[]} sessions Daftar sesi (mis. hasil selectSessions).
 * @param {{ label?: string, scope?: 'sessions'|'single'|'range'|'all', generatedAt?: string, maxColumnCharts?: number }} [options]
 */
export function buildMultiSessionSummary(
  sessions,
  { label, scope = 'sessions', generatedAt = new Date().toISOString(), maxColumnCharts = 4 } = {}
) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    fail('INVALID_SESSIONS', 'Tidak ada sesi yang dapat dirangkum.');
  }
  for (const session of sessions) {
    if (!isPlainObject(session) || !Array.isArray(session.entries)) {
      fail('INVALID_SESSION', 'Data sesi tidak valid: objek sesi dengan daftar "entries" diperlukan.');
    }
  }
  const sessionCodes = sessions
    .map((session) => (typeof session.code === 'string' ? session.code : null))
    .filter(Boolean);
  const resolvedLabel =
    typeof label === 'string' && label.trim() !== ''
      ? label.trim()
      : sessionCodes.join(', ') || 'Sesi terpilih';
  const kind =
    scope === 'single' || scope === 'session' ? 'session_summary' : 'multi_session_summary';

  return buildSnapshot(sessions, {
    kind,
    scope,
    label: resolvedLabel,
    generatedAt,
    maxColumnCharts,
  });
}

function describeSelector(selector) {
  if (selector === 'all' || (isPlainObject(selector) && selector.mode === 'all')) {
    return { scope: 'all', label: 'Semua sesi' };
  }
  if (typeof selector === 'string' && selector.includes('..')) {
    const range = parseSessionRange(selector);
    return { scope: 'range', label: `${range.from}..${range.to}` };
  }
  if (isPlainObject(selector) && selector.mode === 'range') {
    const range = parseSessionRange(`${selector.from}..${selector.to}`);
    return { scope: 'range', label: `${range.from}..${range.to}` };
  }
  const code = normalizeSessionCode(isPlainObject(selector) ? selector.code : selector);
  return { scope: 'single', label: code };
}

/**
 * Membuat snapshot rangkuman untuk room berdasarkan selector sesi:
 * "all" / { mode: "all" }, "S-02" / { mode: "single", code }, atau
 * "S-01..S-03" / { mode: "range", from, to }. Hanya sesi tertutup yang
 * disertakan (aturan selectSessions). Error session-engine diteruskan apa adanya.
 *
 * @param {object} room
 * @param {string | object} [selector='all']
 * @param {{ generatedAt?: string, maxColumnCharts?: number }} [options]
 */
export function buildRoomSummary(
  room,
  selector = 'all',
  { generatedAt = new Date().toISOString(), maxColumnCharts = 4 } = {}
) {
  const selected = selectSessions(room, selector);
  const { scope, label } = describeSelector(selector);
  return buildMultiSessionSummary(selected, {
    label,
    scope,
    generatedAt,
    maxColumnCharts,
  });
}

/**
 * Menutup sesi aktif sekaligus membuat snapshot rangkuman + diagramnya
 * (SPEC.md §3.4). Mengembalikan room baru dan snapshot; objek room lama utuh.
 *
 * @param {object} room
 * @param {string} sessionId
 * @param {{ endedAt?: string, generatedAt?: string, maxColumnCharts?: number }} [options]
 * @returns {{ room: object, snapshot: object }}
 */
export function closeSessionWithSummary(
  room,
  sessionId,
  { endedAt, generatedAt, maxColumnCharts = 4 } = {}
) {
  if (!isPlainObject(room) || !Array.isArray(room.sessions)) {
    // Biarkan session-engine yang melempar INVALID_ROOM.
    return closeSession(room, sessionId);
  }
  const session = room.sessions.find((item) => item?.sessionId === sessionId);
  if (!session || session.status !== 'active') {
    // Melempar SESSION_NOT_FOUND / SESSION_NOT_ACTIVE dari session-engine.
    return closeSession(room, sessionId);
  }

  const endTime = endedAt ?? new Date().toISOString();
  const snapshot = buildSessionSummary(session, {
    generatedAt: generatedAt ?? endTime,
    maxColumnCharts,
  });
  const closedRoom = closeSession(room, sessionId, snapshot, { endedAt: endTime });
  return { room: closedRoom, snapshot };
}

// ---------------------------------------------------------------------------
// Renderer SVG murni (string)
// ---------------------------------------------------------------------------

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateLabel(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  return `${str.slice(0, Math.max(1, maxChars - 1))}…`;
}

const FONT_FAMILY = 'system-ui, -apple-system, Segoe UI, sans-serif';

function renderBarChart(spec, width, height) {
  const labels = Array.isArray(spec.labels) ? spec.labels : [];
  const rawValues = Array.isArray(spec.values) ? spec.values : [];
  const count = Math.max(labels.length, rawValues.length);
  const values = Array.from({ length: count }, (_, index) => {
    const value = rawValues[index];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  });
  const title = spec.title ?? 'Diagram';
  const padX = 14;
  const plotTop = 36;
  const plotBottom = height - 34;
  const plotHeight = Math.max(10, plotBottom - plotTop);
  const plotWidth = width - padX * 2;
  const maxValue = values.length > 0 ? Math.max(...values) : 0;
  const parts = [];

  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="#f8fafc"/>`);
  parts.push(
    `<text x="${padX}" y="20" font-family="${FONT_FAMILY}" font-size="12" font-weight="600" fill="#0f172a">${escapeXml(title)}</text>`
  );

  if (count === 0 || maxValue === 0) {
    parts.push(
      `<text x="${round(width / 2)}" y="${round(height / 2 + 6)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="12" fill="#64748b">Tidak ada data</text>`
    );
    return parts.join('');
  }

  const slot = plotWidth / count;
  const barWidth = Math.min(slot * 0.62, 48);
  const baseline = plotBottom;
  const maxChars = Math.max(3, Math.floor(slot / 6));

  parts.push(
    `<line x1="${padX}" y1="${baseline}" x2="${width - padX}" y2="${baseline}" stroke="#cbd5e1" stroke-width="1"/>`
  );

  values.forEach((value, index) => {
    const barHeight = (value / maxValue) * plotHeight;
    const x = padX + slot * index + (slot - barWidth) / 2;
    const y = baseline - barHeight;
    const centerX = padX + slot * index + slot / 2;
    const label = String(labels[index] ?? `#${index + 1}`);
    const valueText = formatNumberId(value, 2);

    parts.push(
      `<rect x="${round(x)}" y="${round(y)}" width="${round(barWidth)}" height="${round(barHeight)}" rx="3" fill="${BAR_COLOR}"><title>${escapeXml(label)}: ${escapeXml(valueText)}</title></rect>`
    );
    parts.push(
      `<text x="${round(centerX)}" y="${round(y - 4)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="10" fill="#334155">${escapeXml(valueText)}</text>`
    );
    parts.push(
      `<text x="${round(centerX)}" y="${baseline + 15}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="10" fill="#475569">${escapeXml(truncateLabel(label, maxChars))}</text>`
    );
  });

  return parts.join('');
}

function renderDonutChart(spec, width, height) {
  const labels = Array.isArray(spec.labels) ? spec.labels : [];
  const values = (Array.isArray(spec.values) ? spec.values : []).map((value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  );
  const title = spec.title ?? 'Diagram';
  const total = values.reduce((sum, value) => sum + value, 0);
  const parts = [];

  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="#f8fafc"/>`);
  parts.push(
    `<text x="14" y="20" font-family="${FONT_FAMILY}" font-size="12" font-weight="600" fill="#0f172a">${escapeXml(title)}</text>`
  );

  if (total === 0) {
    parts.push(
      `<text x="${round(width / 2)}" y="${round(height / 2 + 10)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="12" fill="#64748b">Tidak ada data</text>`
    );
    return parts.join('');
  }

  const cx = Math.min(78, width * 0.24);
  const cy = height / 2 + 12;
  const radius = Math.max(24, Math.min(46, height / 2 - 34));
  const strokeWidth = 16;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;

  values.forEach((value, index) => {
    const length = (value / total) * circumference;
    if (value > 0) {
      const color = DONUT_COLORS[index % DONUT_COLORS.length];
      const label = labels[index] ?? `#${index + 1}`;
      parts.push(
        `<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(radius)}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-dasharray="${round(length)} ${round(circumference - length)}" stroke-dashoffset="${round(-offset)}" transform="rotate(-90 ${round(cx)} ${round(cy)})"><title>${escapeXml(label)}: ${escapeXml(formatNumberId(value, 2))}</title></circle>`
      );
    }
    offset += length;
  });

  const percent =
    Number.isFinite(spec.meta?.percent) && values.length > 0
      ? spec.meta.percent
      : values.length > 0
        ? Math.round((values[0] / total) * 100)
        : 0;
  parts.push(
    `<text x="${round(cx)}" y="${round(cy + 5)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="18" font-weight="700" fill="#0f172a">${escapeXml(percent)}%</text>`
  );

  const legendX = Math.round(cx + radius + 28);
  const rowHeight = 22;
  const startY = cy - ((values.length - 1) * rowHeight) / 2 + 4;
  const legendChars = Math.max(8, Math.floor((width - legendX - 24) / 6));
  values.forEach((value, index) => {
    const y = startY + index * rowHeight;
    const color = DONUT_COLORS[index % DONUT_COLORS.length];
    const label = labels[index] ?? `#${index + 1}`;
    const text = `${label} (${formatNumberId(value, 2)})`;
    parts.push(
      `<rect x="${legendX}" y="${round(y - 9)}" width="10" height="10" rx="2" fill="${color}"/>`
    );
    parts.push(
      `<text x="${legendX + 16}" y="${round(y)}" font-family="${FONT_FAMILY}" font-size="11" fill="#334155">${escapeXml(truncateLabel(text, legendChars))}</text>`
    );
  });

  return parts.join('');
}

/**
 * Merender satu `ChartSpec` menjadi string SVG mandiri (tanpa DOM).
 * Tipe yang didukung: "bar" dan "donut". Teks selalu di-escape.
 *
 * @param {{ type: 'bar'|'donut', title?: string, labels?: string[], values?: number[], meta?: object }} spec
 * @param {{ width?: number, height?: number }} [options]
 * @returns {string}
 */
export function renderChartSvg(spec, { width = CHART_WIDTH_DEFAULT, height = CHART_HEIGHT_DEFAULT } = {}) {
  if (!isPlainObject(spec) || !['bar', 'donut'].includes(spec.type)) {
    fail('INVALID_CHART', 'Spesifikasi diagram tidak valid: tipe "bar" atau "donut" diperlukan.');
  }
  const w = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : CHART_WIDTH_DEFAULT;
  const h = typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : CHART_HEIGHT_DEFAULT;
  const inner = spec.type === 'bar' ? renderBarChart(spec, w, h) : renderDonutChart(spec, w, h);
  const title = spec.title ?? 'Diagram';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" ` +
    `role="img" aria-label="${escapeXml(title)}" class="chart-svg">${inner}</svg>`
  );
}
