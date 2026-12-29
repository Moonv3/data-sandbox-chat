/**
 * data-processor.js — Parsing input (teks/file), deteksi masalah data, pencarian,
 * serta review + interpretasi data.
 *
 * Modul ini murni: tidak menyentuh DOM maupun localStorage. Untuk input file,
 * pemanggil (UI) membaca isi file menjadi teks lalu meneruskannya ke `parseInput`
 * bersama `fileName` agar format dapat dideteksi.
 *
 * Prinsip "beritahu dulu" (SPEC.md §3.2): data bermasalah TIDAK dihapus atau
 * diubah diam-diam. Semua masalah dikumpulkan sebagai `DataIssue` dan data asli
 * tetap tersimpan di `row.raw` / `row.values`.
 *
 * Fase 2 — lihat SPEC.md §2.4 & §3.1–3.3.
 */

const ISSUE_TYPES = ['empty_field', 'invalid_number', 'malformed_row', 'unparsed_format'];
const FORMAT_OPTIONS = ['auto', 'csv', 'json', 'lines'];
const DELIMITER_CANDIDATES = [',', ';', '\t', '|'];
const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const LINES_COLUMN = 'teks';
const JSON_PRIMITIVE_COLUMN = 'nilai';

/** Error terstruktur dari data processor; `code` stabil untuk dipakai UI/tes. */
export class DataProcessorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DataProcessorError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new DataProcessorError(code, message);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyValue(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function issue(rowIndex, field, issueType, rawValue, message) {
  return { rowIndex, field, issueType, rawValue, message };
}

function fileExtension(fileName) {
  const lower = String(fileName ?? '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot === -1 ? '' : lower.slice(dot + 1);
}

function nonEmptyLines(text) {
  return text.split(/\r\n|\n|\r/).filter((line) => line.trim() !== '');
}

function snippet(text, maxLength = 120) {
  const compact = String(text).replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

/** Mengubah nilai sel apa pun menjadi angka; null bila kosong atau bukan angka valid. */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !NUMBER_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function cellText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

// ---------------------------------------------------------------------------
// Deteksi format & delimiter
// ---------------------------------------------------------------------------

function countOutsideQuotes(line, delimiter) {
  let count = 0;
  let inQuotes = false;
  for (const char of line) {
    if (char === '"') inQuotes = !inQuotes;
    else if (char === delimiter && !inQuotes) count += 1;
  }
  return count;
}

/**
 * Memilih delimiter yang paling konsisten pada beberapa baris pertama.
 * Mengembalikan null bila tidak ada kandidat yang meyakinkan.
 */
function pickDelimiter(lines) {
  const sample = lines.slice(0, 10);
  if (sample.length < 2) return null;

  let best = null;
  for (const delimiter of DELIMITER_CANDIDATES) {
    const counts = sample.map((line) => countOutsideQuotes(line, delimiter));
    const frequency = new Map();
    for (const count of counts) frequency.set(count, (frequency.get(count) ?? 0) + 1);

    let modeCount = 0;
    let modeFreq = 0;
    for (const [count, freq] of frequency) {
      if (count > 0 && freq > modeFreq) {
        modeCount = count;
        modeFreq = freq;
      }
    }
    if (modeFreq < 2) continue;
    if (modeFreq / sample.length < 0.6) continue;

    const candidate = { delimiter, modeCount, modeFreq };
    if (
      best === null ||
      candidate.modeFreq > best.modeFreq ||
      (candidate.modeFreq === best.modeFreq && candidate.modeCount > best.modeCount)
    ) {
      best = candidate;
    }
  }
  return best ? best.delimiter : null;
}

/**
 * Menebak format data: "json" | "csv" | "lines".
 * Ekstensi file (.json/.csv/.tsv) mengarahkan format; .log selalu "lines".
 */
export function detectFormat(rawText, { fileName = '' } = {}) {
  if (typeof rawText !== 'string') fail('INVALID_INPUT', 'Data masukan harus berupa teks.');
  const trimmed = rawText.trim();
  if (trimmed === '') return 'lines';

  const ext = fileExtension(fileName);
  if (ext === 'json') return 'json';
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (ext === 'log') return 'lines';
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return 'json';

  const lines = nonEmptyLines(rawText);
  if (lines.length >= 2 && pickDelimiter(lines) !== null) return 'csv';
  return 'lines';
}

// ---------------------------------------------------------------------------
// Tokenizer CSV
// ---------------------------------------------------------------------------

function tokenizeDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let quoteClosed = false;
  let unterminatedQuote = false;
  let i = 0;

  const endField = () => {
    row.push(field);
    field = '';
    quoteClosed = false;
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        quoteClosed = true;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"' && field === '' && !quoteClosed) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (char === delimiter) {
      endField();
      i += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      endRow();
      i += 1;
      continue;
    }
    field += char;
    i += 1;
  }

  if (inQuotes) unterminatedQuote = true;
  if (field !== '' || row.length > 0) endRow();

  return { rows, unterminatedQuote };
}

// ---------------------------------------------------------------------------
// Parser per format
// ---------------------------------------------------------------------------

function normalizeHeader(rawHeader, issues) {
  const used = new Map();
  return rawHeader.map((cell, index) => {
    const original = cell === null || cell === undefined ? '' : String(cell);
    let name = original.trim();
    if (name === '') {
      name = `kolom_${index + 1}`;
      issues.push(
        issue(
          null,
          name,
          'empty_field',
          original,
          `Nama kolom ke-${index + 1} kosong; kolom diberi nama sementara "${name}".`
        )
      );
    }
    if (used.has(name)) {
      const count = used.get(name) + 1;
      used.set(name, count);
      const unique = `${name}_${count}`;
      issues.push(
        issue(
          null,
          name,
          'malformed_row',
          original,
          `Nama kolom "${name}" muncul lebih dari sekali; kolom berikutnya dinamai "${unique}".`
        )
      );
      name = unique;
    } else {
      used.set(name, 1);
    }
    return name;
  });
}

function parseCsvInput(rawText, { fileName = '', delimiter } = {}) {
  const issues = [];
  let resolvedDelimiter = delimiter;

  if (resolvedDelimiter === undefined) {
    if (fileExtension(fileName) === 'tsv') {
      resolvedDelimiter = '\t';
    } else {
      resolvedDelimiter = pickDelimiter(nonEmptyLines(rawText)) ?? ',';
    }
  }

  const { rows: tokenized, unterminatedQuote } = tokenizeDelimited(rawText, resolvedDelimiter);
  if (unterminatedQuote) {
    issues.push(
      issue(
        null,
        null,
        'unparsed_format',
        snippet(rawText),
        'Tanda kutip (") tidak ditutup dengan benar; sebagian data mungkin tergabung.'
      )
    );
  }

  const nonBlank = tokenized.filter((fields) => !(fields.length === 1 && fields[0].trim() === ''));
  if (nonBlank.length === 0) {
    issues.push(issue(null, null, 'unparsed_format', snippet(rawText), 'Tidak ada baris data yang dapat diurai.'));
    return { columns: [], rows: [], issues, delimiter: resolvedDelimiter };
  }

  const rawHeader = nonBlank[0];
  const columns = normalizeHeader(rawHeader, issues);
  const rows = nonBlank.slice(1).map((fields, rowIndex) => {
    const values = {};
    columns.forEach((name, columnIndex) => {
      values[name] = columnIndex < fields.length ? fields[columnIndex] : null;
    });
    if (fields.length !== columns.length) {
      issues.push(
        issue(
          rowIndex,
          null,
          'malformed_row',
          fields,
          `Baris ${rowIndex + 1} memiliki ${fields.length} kolom, seharusnya ${columns.length} kolom.`
        )
      );
    }
    return { rowIndex, raw: fields, values };
  });

  if (rows.length === 0) {
    issues.push(
      issue(
        null,
        null,
        'unparsed_format',
        rawHeader,
        'Data hanya berisi baris header tanpa baris data. Tambahkan minimal satu baris data.'
      )
    );
  }

  return { columns, rows, issues, delimiter: resolvedDelimiter };
}

function parseJsonInput(rawText) {
  const issues = [];
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    issues.push(
      issue(null, null, 'unparsed_format', snippet(rawText), `Format JSON tidak valid: ${error.message}`)
    );
    return { columns: [], rows: [], issues };
  }

  let entries;
  if (Array.isArray(parsed)) entries = parsed;
  else if (isPlainObject(parsed)) entries = [parsed];
  else {
    issues.push(
      issue(
        null,
        null,
        'unparsed_format',
        parsed,
        'JSON harus berupa array objek, misalnya [{"nama": "A", "nilai": 1}], atau satu objek tunggal.'
      )
    );
    return { columns: [], rows: [], issues };
  }

  if (entries.length === 0) {
    issues.push(issue(null, null, 'unparsed_format', parsed, 'Array JSON kosong; tidak ada data untuk diolah.'));
    return { columns: [], rows: [], issues };
  }

  const allPrimitive = entries.every(
    (entry) => entry === null || ['string', 'number', 'boolean'].includes(typeof entry)
  );
  if (allPrimitive) {
    return {
      columns: [JSON_PRIMITIVE_COLUMN],
      rows: entries.map((entry, rowIndex) => ({
        rowIndex,
        raw: entry,
        values: { [JSON_PRIMITIVE_COLUMN]: entry },
      })),
      issues,
    };
  }

  const objects = entries.filter(isPlainObject);
  if (objects.length === 0) {
    issues.push(
      issue(
        null,
        null,
        'unparsed_format',
        snippet(rawText),
        'Array JSON harus berisi objek, misalnya [{"nama": "A", "nilai": 1}].'
      )
    );
    return { columns: [], rows: [], issues };
  }

  const rawKeys = [];
  const seenKeys = new Set();
  for (const object of objects) {
    for (const key of Object.keys(object)) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        rawKeys.push(key);
      }
    }
  }
  const columns = normalizeHeader(rawKeys, issues);
  const keyMap = new Map(rawKeys.map((key, index) => [key, columns[index]]));

  if (columns.length === 0) {
    issues.push(issue(null, null, 'unparsed_format', snippet(rawText), 'Objek JSON tidak memiliki properti data.'));
    return { columns: [], rows: [], issues };
  }

  const rows = entries.map((entry, rowIndex) => {
    if (isPlainObject(entry)) {
      const values = {};
      for (const key of Object.keys(entry)) values[keyMap.get(key)] = entry[key];
      return { rowIndex, raw: entry, values };
    }
    issues.push(
      issue(rowIndex, null, 'malformed_row', entry, `Baris ${rowIndex + 1} bukan objek JSON yang valid.`)
    );
    // structureInvalid: baris ini tidak dicek per kolom agar tidak membanjiri laporan.
    return { rowIndex, raw: entry, values: {}, structureInvalid: true };
  });

  return { columns, rows, issues };
}

function parseLinesInput(rawText) {
  const rows = nonEmptyLines(rawText).map((line, rowIndex) => ({
    rowIndex,
    raw: line,
    values: { [LINES_COLUMN]: line },
  }));
  return { columns: [LINES_COLUMN], rows, issues: [] };
}

// ---------------------------------------------------------------------------
// Tipe kolom & validasi nilai
// ---------------------------------------------------------------------------

function inferColumnTypes(columns, rows, overrides) {
  const types = {};
  for (const column of columns) {
    const explicit = overrides[column];
    if (explicit === 'number' || explicit === 'text') {
      types[column] = explicit;
      continue;
    }
    let numeric = 0;
    let nonNumeric = 0;
    for (const row of rows) {
      if (row.structureInvalid) continue;
      const raw = hasOwn(row.values, column) ? row.values[column] : null;
      if (isEmptyValue(raw)) continue;
      if (toNumber(raw) !== null) numeric += 1;
      else nonNumeric += 1;
    }
    // Kolom dianggap numerik bila ada angka valid dan jumlahnya >= nilai non-angka.
    types[column] = numeric > 0 && numeric >= nonNumeric ? 'number' : 'text';
  }
  return types;
}

function validateRows(columns, rows, columnTypes) {
  const issues = [];
  const finalRows = rows.map((row) => {
    const numbers = {};
    if (row.structureInvalid) {
      return { rowIndex: row.rowIndex, raw: row.raw, values: row.values, numbers };
    }
    for (const column of columns) {
      const raw = hasOwn(row.values, column) ? row.values[column] : null;
      if (isEmptyValue(raw)) {
        issues.push(
          issue(
            row.rowIndex,
            column,
            'empty_field',
            raw ?? null,
            `Nilai kosong pada kolom "${column}" (baris ${row.rowIndex + 1}).`
          )
        );
        continue;
      }
      if (columnTypes[column] === 'number') {
        const num = toNumber(raw);
        if (num === null) {
          issues.push(
            issue(
              row.rowIndex,
              column,
              'invalid_number',
              raw,
              `Nilai "${cellText(raw)}" pada kolom "${column}" (baris ${row.rowIndex + 1}) bukan angka yang valid.`
            )
          );
        } else {
          numbers[column] = num;
        }
      }
    }
    return { rowIndex: row.rowIndex, raw: row.raw, values: row.values, numbers };
  });
  return { rows: finalRows, issues };
}

function sortIssues(issues) {
  return issues
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const left = a.item.rowIndex;
      const right = b.item.rowIndex;
      const leftKey = left === null || left === undefined ? -1 : left;
      const rightKey = right === null || right === undefined ? -1 : right;
      if (leftKey !== rightKey) return leftKey - rightKey;
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

/**
 * Mengurai data masukan (teks tempelan maupun isi file) menjadi tabel baris/kolom
 * dan melaporkan masalah data tanpa mengubah data asli.
 *
 * @param {string} rawText Isi data mentah.
 * @param {object} [options]
 * @param {'auto'|'csv'|'json'|'lines'} [options.format='auto']
 * @param {string} [options.fileName=''] Nama file (untuk deteksi format/ekstensi).
 * @param {string} [options.delimiter] Delimiter CSV eksplisit (mis. ";" atau "\t").
 * @param {Record<string, 'number'|'text'>} [options.columnTypes] Override tipe kolom.
 * @returns {{ format: 'csv'|'json'|'lines', delimiter?: string, columns: string[],
 *   columnTypes: Record<string, 'number'|'text'>,
 *   rows: Array<{ rowIndex: number, raw: unknown, values: Record<string, unknown>, numbers: Record<string, number> }>,
 *   issues: Array<{ rowIndex: number|null, field: string|null, issueType: string, rawValue: unknown, message: string }>,
 *   totalRows: number }}
 */
export function parseInput(rawText, { format = 'auto', fileName = '', delimiter, columnTypes = {} } = {}) {
  if (typeof rawText !== 'string') fail('INVALID_INPUT', 'Data masukan harus berupa teks.');
  if (rawText.trim() === '') {
    fail('EMPTY_INPUT', 'Tidak ada data untuk diproses. Tempel data atau unggah file yang berisi data.');
  }
  if (!FORMAT_OPTIONS.includes(format)) {
    fail('INVALID_OPTION', `Format "${format}" tidak dikenal. Gunakan "auto", "csv", "json", atau "lines".`);
  }
  if (columnTypes === null || typeof columnTypes !== 'object' || Array.isArray(columnTypes)) {
    fail('INVALID_OPTION', 'Opsi columnTypes harus berupa objek, misalnya { "jam": "number" }.');
  }
  for (const [column, type] of Object.entries(columnTypes)) {
    if (type !== 'number' && type !== 'text') {
      fail('INVALID_OPTION', `Tipe kolom "${column}" tidak dikenal: "${type}". Gunakan "number" atau "text".`);
    }
  }

  const resolvedFormat = format === 'auto' ? detectFormat(rawText, { fileName }) : format;
  let parsed;
  if (resolvedFormat === 'json') parsed = parseJsonInput(rawText);
  else if (resolvedFormat === 'csv') parsed = parseCsvInput(rawText, { fileName, delimiter });
  else parsed = parseLinesInput(rawText);

  const types = inferColumnTypes(parsed.columns, parsed.rows, columnTypes);
  const validated = validateRows(parsed.columns, parsed.rows, types);
  const issues = sortIssues([...parsed.issues, ...validated.issues]);

  const result = {
    format: resolvedFormat,
    columns: parsed.columns,
    columnTypes: types,
    rows: validated.rows,
    issues,
    totalRows: validated.rows.length,
  };
  if (parsed.delimiter !== undefined) result.delimiter = parsed.delimiter;
  return result;
}

// ---------------------------------------------------------------------------
// Ringkasan masalah & opsi tindakan ("beritahu dulu")
// ---------------------------------------------------------------------------

function assertResult(result) {
  if (
    !result ||
    typeof result !== 'object' ||
    !Array.isArray(result.columns) ||
    !Array.isArray(result.rows) ||
    !Array.isArray(result.issues)
  ) {
    fail('INVALID_DATA', 'Hasil parsing data tidak valid: objek dengan columns, rows, dan issues diperlukan.');
  }
}

function totalRowsOf(result) {
  return Number.isInteger(result.totalRows) && result.totalRows >= 0 ? result.totalRows : result.rows.length;
}

/**
 * Merangkum daftar masalah: total, jumlah per jenis, baris terdampak, dan jumlah
 * baris bersih. Masalah tingkat-atas (rowIndex null) tidak dihitung sebagai baris.
 */
export function summarizeIssues(issues, totalRows = 0) {
  if (!Array.isArray(issues)) fail('INVALID_DATA', 'Daftar masalah data harus berupa array.');
  const byType = Object.fromEntries(ISSUE_TYPES.map((type) => [type, 0]));
  const affected = new Set();
  for (const item of issues) {
    if (!item || typeof item !== 'object') continue;
    if (hasOwn(byType, item.issueType)) byType[item.issueType] += 1;
    if (Number.isInteger(item.rowIndex) && item.rowIndex >= 0) affected.add(item.rowIndex);
  }
  const affectedRows = [...affected].sort((a, b) => a - b);
  const rowTotal = Number.isInteger(totalRows) && totalRows > 0 ? totalRows : 0;
  return {
    total: issues.length,
    byType,
    affectedRows,
    affectedRowCount: affectedRows.length,
    cleanRowCount: Math.max(0, rowTotal - affectedRows.length),
  };
}

/** Baris yang bebas masalah; hanya dipakai bila pengguna memilih memproses baris valid. */
export function getCleanRows(result) {
  assertResult(result);
  const affected = new Set(summarizeIssues(result.issues, totalRowsOf(result)).affectedRows);
  return result.rows.filter((row) => !affected.has(row.rowIndex));
}

/** Baris yang memiliki setidaknya satu masalah data. */
export function getProblemRows(result) {
  assertResult(result);
  const affected = new Set(summarizeIssues(result.issues, totalRowsOf(result)).affectedRows);
  return result.rows.filter((row) => affected.has(row.rowIndex));
}

/**
 * Opsi tindakan yang ditawarkan setelah data diperiksa. Saat ada masalah, data
 * tidak diproses otomatis: pengguna harus memilih salah satu opsi.
 */
export function getActionOptions(result) {
  assertResult(result);
  const summary = summarizeIssues(result.issues, totalRowsOf(result));
  if (summary.total === 0) {
    return [
      { id: 'process', label: 'Proses data' },
      { id: 'cancel', label: 'Batalkan' },
    ];
  }
  const options = [
    { id: 'review_issues', label: `Tinjau laporan masalah (${summary.total} masalah)` },
  ];
  if (summary.cleanRowCount > 0) {
    options.push({
      id: 'process_valid_only',
      label: `Proses hanya ${summary.cleanRowCount} baris yang valid`,
    });
  }
  options.push({ id: 'cancel', label: 'Batalkan' });
  return options;
}

/** Menyusun teks laporan masalah untuk pesan chat `issue_report`. */
export function formatIssueReport(result, { maxLines = 20 } = {}) {
  assertResult(result);
  const summary = summarizeIssues(result.issues, totalRowsOf(result));
  if (summary.total === 0) return 'Tidak ditemukan masalah data. Data siap diolah.';

  const lines = [
    `Laporan masalah data: ${summary.total} masalah ditemukan. Data asli tidak diubah atau dihapus.`,
  ];
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 20;
  const shown = result.issues.slice(0, limit);
  for (const item of shown) {
    const where = [];
    if (Number.isInteger(item.rowIndex)) where.push(`Baris ${item.rowIndex + 1}`);
    if (item.field) where.push(`kolom "${item.field}"`);
    const prefix = where.length > 0 ? `[${where.join(', ')}] ` : '';
    lines.push(`- ${prefix}${item.message}`);
  }
  if (result.issues.length > shown.length) {
    lines.push(`- ... dan ${result.issues.length - shown.length} masalah lainnya.`);
  }
  lines.push('Tinjau laporan ini sebelum memproses atau mengunduh data.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Pencarian data
// ---------------------------------------------------------------------------

/**
 * Mencari baris yang memuat kata kunci pada kolom nilai (values).
 * Pencarian tidak peka huruf besar/kecil secara bawaan dan tidak membedakan tipe.
 *
 * @param {Array<{ rowIndex: number, values: Record<string, unknown> }>} rows
 * @param {string} query
 * @param {{ fields?: string[], caseSensitive?: boolean }} [options]
 * @returns {Array<{ row: object, rowIndex: number, matchedFields: string[] }>}
 */
export function searchRows(rows, query, { fields, caseSensitive = false } = {}) {
  if (!Array.isArray(rows)) fail('INVALID_DATA', 'Data baris untuk pencarian harus berupa array.');
  if (typeof query !== 'string') fail('INVALID_QUERY', 'Kata kunci pencarian harus berupa teks.');
  const needle = query.trim();
  if (needle === '') return [];
  if (fields !== undefined && !Array.isArray(fields)) {
    fail('INVALID_QUERY', 'Daftar kolom pencarian (fields) harus berupa array.');
  }

  const normalizedNeedle = caseSensitive ? needle : needle.toLowerCase();
  const matches = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !row.values || typeof row.values !== 'object') continue;
    const keys = fields !== undefined ? fields : Object.keys(row.values);
    const matchedFields = [];
    for (const field of keys) {
      if (!hasOwn(row.values, field)) continue;
      const value = row.values[field];
      if (value === null || value === undefined) continue;
      const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
      if (text === '') continue;
      const haystack = caseSensitive ? text : text.toLowerCase();
      if (haystack.includes(normalizedNeedle)) matchedFields.push(field);
    }
    if (matchedFields.length > 0) {
      matches.push({ row, rowIndex: row.rowIndex, matchedFields });
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Review & interpretasi
// ---------------------------------------------------------------------------

function median(sorted) {
  const length = sorted.length;
  if (length === 0) return null;
  const mid = Math.floor(length / 2);
  return length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quartiles(sorted) {
  const length = sorted.length;
  const mid = Math.floor(length / 2);
  const lower = sorted.slice(0, mid);
  const upper = length % 2 === 0 ? sorted.slice(mid) : sorted.slice(mid + 1);
  return {
    q1: lower.length > 0 ? median(lower) : sorted[0],
    q3: upper.length > 0 ? median(upper) : sorted[0],
  };
}

function buildHistogram(numbers, min, max) {
  if (min === max) return [{ from: min, to: max, count: numbers.length }];
  const bucketCount = Math.min(5, numbers.length);
  const width = (max - min) / bucketCount;
  const buckets = Array.from({ length: bucketCount }, (_, index) => ({
    from: min + index * width,
    to: index === bucketCount - 1 ? max : min + (index + 1) * width,
    count: 0,
  }));
  for (const value of numbers) {
    const index = Math.min(bucketCount - 1, Math.floor((value - min) / width));
    buckets[index].count += 1;
  }
  return buckets;
}

function reviewNumericColumn(name, rows) {
  const numbers = [];
  let filled = 0;
  for (const row of rows) {
    const raw = hasOwn(row.values, name) ? row.values[name] : null;
    if (isEmptyValue(raw)) continue;
    filled += 1;
    const num = row.numbers?.[name];
    if (typeof num === 'number' && Number.isFinite(num)) numbers.push(num);
  }

  const sorted = [...numbers].sort((a, b) => a - b);
  const summary = {
    name,
    type: 'number',
    filled,
    empty: rows.length - filled,
    validCount: numbers.length,
    invalidCount: filled - numbers.length,
    uniqueCount: new Set(numbers).size,
    sum: null,
    mean: null,
    median: null,
    min: null,
    max: null,
    q1: null,
    q3: null,
    outliers: [],
    histogram: [],
    topValues: [],
  };
  if (sorted.length === 0) return summary;

  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const { q1, q3 } = quartiles(sorted);
  const iqr = q3 - q1;
  const lowerFence = q1 - 1.5 * iqr;
  const upperFence = q3 + 1.5 * iqr;
  const sum = numbers.reduce((total, value) => total + value, 0);

  summary.sum = sum;
  summary.mean = sum / sorted.length;
  summary.median = median(sorted);
  summary.min = min;
  summary.max = max;
  summary.q1 = q1;
  summary.q3 = q3;
  summary.outliers = sorted.filter((value) => value < lowerFence || value > upperFence);
  summary.histogram = buildHistogram(numbers, min, max);
  return summary;
}

function reviewTextColumn(name, rows) {
  const texts = [];
  for (const row of rows) {
    const raw = hasOwn(row.values, name) ? row.values[name] : null;
    if (isEmptyValue(raw)) continue;
    texts.push(cellText(raw));
  }
  const counts = new Map();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);

  const topValues = [...counts.entries()]
    .map(([value, count]) => ({ value, count, percent: count / texts.length }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'id'))
    .slice(0, 5);

  return {
    name,
    type: 'text',
    filled: texts.length,
    empty: rows.length - texts.length,
    validCount: texts.length,
    invalidCount: 0,
    uniqueCount: counts.size,
    sum: null,
    mean: null,
    median: null,
    min: null,
    max: null,
    q1: null,
    q3: null,
    outliers: [],
    histogram: [],
    topValues,
  };
}

function formatNumber(value) {
  if (value === null || value === undefined) return '-';
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 }).format(value);
}

function describeIssueCounts(byType) {
  const labels = {
    empty_field: 'sel kosong',
    invalid_number: 'angka tidak valid',
    malformed_row: 'baris rusak',
    unparsed_format: 'format tidak terurai',
  };
  return ISSUE_TYPES.filter((type) => byType[type] > 0)
    .map((type) => `${byType[type]} ${labels[type]}`)
    .join(', ');
}

function buildInterpretation(review) {
  const { rowCount, columnCount, emptyCells, totalCells, columns, issues } = review;
  const sentences = [];

  if (rowCount === 0) sentences.push('Belum ada baris data yang dapat dianalisis.');
  else sentences.push(`Data berisi ${rowCount} baris dan ${columnCount} kolom.`);

  if (totalCells > 0) {
    const percent = Math.round(review.completeness * 100);
    sentences.push(
      emptyCells === 0
        ? 'Semua sel terisi lengkap (kelengkapan 100%).'
        : `Kelengkapan data ${percent}%: ${emptyCells} dari ${totalCells} sel kosong.`
    );
  }

  for (const column of columns) {
    if (column.filled === 0) {
      sentences.push(`Kolom "${column.name}" seluruhnya kosong.`);
      continue;
    }
    if (column.type === 'number') {
      if (column.validCount === 0) {
        sentences.push(`Kolom "${column.name}" ditandai numerik tetapi tidak memiliki angka valid.`);
        continue;
      }
      let sentence =
        `Kolom "${column.name}" (numerik): rata-rata ${formatNumber(column.mean)}, ` +
        `median ${formatNumber(column.median)}, rentang ${formatNumber(column.min)}–${formatNumber(column.max)}.`;
      if (column.outliers.length > 0) {
        const shown = column.outliers.slice(0, 5).map(formatNumber).join(', ');
        const suffix = column.outliers.length > 5 ? ', ...' : '';
        sentence += ` Ada ${column.outliers.length} nilai menonjol (${shown}${suffix}).`;
      }
      if (column.invalidCount > 0) {
        sentence += ` ${column.invalidCount} nilai bukan angka valid dan belum dihitung.`;
      }
      sentences.push(sentence);
      continue;
    }
    const top = column.topValues[0];
    let sentence = `Kolom "${column.name}" (teks): ${column.uniqueCount} nilai unik`;
    if (top && column.uniqueCount > 1) {
      sentence += `; nilai tersering "${top.value}" (${top.count} kali, ${Math.round(top.percent * 100)}%)`;
    } else if (top) {
      sentence += `; seluruhnya bernilai "${top.value}"`;
    }
    sentence += '.';
    sentences.push(sentence);
  }

  if (issues.total > 0) {
    sentences.push(
      `Masih ada ${issues.total} masalah data (${describeIssueCounts(issues.byType)}). ` +
        'Tinjau laporan masalah sebelum data diolah atau diunduh.'
    );
  } else {
    sentences.push('Tidak ditemukan masalah data; data siap diolah.');
  }
  return sentences.join(' ');
}

/**
 * Review data: kelengkapan, statistik per kolom (numerik/teks), distribusi,
 * nilai menonjol, ringkasan masalah, dan interpretasi naratif berbahasa Indonesia.
 *
 * @param {ReturnType<typeof parseInput>} result
 */
export function reviewData(result) {
  assertResult(result);
  const { columns, rows, columnTypes = {} } = result;
  const totalCells = rows.length * columns.length;

  const columnSummaries = columns.map((name) =>
    columnTypes[name] === 'number' ? reviewNumericColumn(name, rows) : reviewTextColumn(name, rows)
  );
  const filledCells = columnSummaries.reduce((total, column) => total + column.filled, 0);
  const emptyCells = totalCells - filledCells;
  const issues = summarizeIssues(result.issues, totalRowsOf(result));

  const review = {
    rowCount: rows.length,
    columnCount: columns.length,
    totalCells,
    filledCells,
    emptyCells,
    completeness: totalCells === 0 ? 1 : filledCells / totalCells,
    columns: columnSummaries,
    issues,
    interpretation: '',
  };
  review.interpretation = buildInterpretation(review);
  return review;
}
