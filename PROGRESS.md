# PROGRESS.md — Kemajuan Proyek (Spec-Driven Development)

## Prinsip SDD & Efisiensi Sesi
- Spesifikasi (`SPEC.md` & `REQ.md`) ditetapkan sebelum implementasi fitur baru.
- Kerjakan **1 fase per sesi** di OpenCode agar konteks tetap ringkas dan terhindar dari kehabisan token.
- Lakukan `git commit` pada akhir setiap fase yang lulus verifikasi.

## Tahapan Fase
- [x] **Fase 0 — Spesifikasi SDD:** Penyusunan `SPEC.md`, `REQ.md`, `PROGRESS.md`, dan `AGENTS.md`.
- [x] **Fase 1 — Session & Range Engine (`src/session-engine.js`):** Pembuatan room, buka/tutup sesi dengan kode unik (`S-01`, dst.), serta seleksi sesi tunggal / semua sesi / rentang sesi.
- [x] **Fase 2 — Data Ingestion, Issue Reporter, Search & Review (`src/data-processor.js`):** Parsing input teks & file, deteksi & pelaporan masalah data ("beritahu dulu"), pencarian data, serta review + interpretasi.
- [x] **Fase 3 — End-of-Session Summary, Visualization & Export (`src/analyzer-viz.js`, `src/storage.js`):** Rangkuman & diagram otomatis saat sesi berakhir atau lintas/rentang sesi, pencarian riwayat, persistensi lokal, dan fitur download.
- [x] **Fase 4 — Desktop Chat UI, Detail Modal & EasyTouch Shortcut (`index.html`, `styles.css`, `src/app.js`):** Antarmuka chat desktop, ringkasan + visualisasi di bubble, tombol buka detail, dan tombol bulat *shortcut* di pojok.
- [x] **Fase 5 — Verifikasi SDD & Upgradability Polish:** Pengujian menyeluruh skenario utama & *edge case*, penyelarasan akhir terhadap `SPEC.md`/`REQ.md`, dan kesiapan modul untuk *upgrade*.

## Fase Aktif
- **Selesai** — seluruh fase (0–5) telah dikerjakan dan diverifikasi; MVP lengkap.

## Catatan Penyelesaian
- **Fase 1 (selesai, 2026-12-29):** `src/session-engine.js` + `tests/session-engine.test.js` (27 tes lulus via `npm test`). API: `createRoom`, `startSession`, `closeSession`, `getActiveSession`, `appendEntry`, `getSessionByCode`, `selectSessions`, `normalizeSessionCode`, `parseSessionRange`, `SessionEngineError`.
  - Semua fungsi murni dan immutable (mengembalikan room baru).
  - Kode sesi berurutan `S-01`, `S-02`, ... dan tidak dipakai ulang berkat `nextSessionNumber` di room.
  - `selectSessions` menerima `"all"`, `"S-02"`, `"S-01..S-03"`, atau `{ mode: "all" | "single" | "range" }`; hanya sesi tertutup yang terpilih, hasil terurut naik.
  - Error terstruktur (`SessionEngineError.code`): `INVALID_TITLE`, `INVALID_TOPIC_TYPE`, `INVALID_ROOM_ID`, `INVALID_ROOM`, `INVALID_SESSION_CODE`, `INVALID_RANGE`, `INVALID_SELECTOR`, `INVALID_SNAPSHOT`, `INVALID_ENTRY`, `SESSION_ACTIVE`, `SESSION_NOT_FOUND`, `SESSION_NOT_ACTIVE`, `SESSION_NOT_CLOSED`, `NO_ACTIVE_SESSION`, `NO_SESSIONS_SELECTED`.
- **Fase 2 (selesai, 2026-12-29):** `src/data-processor.js` + `tests/data-processor.test.js` (32 tes; total 59 tes lulus via `npm test`). API: `parseInput`, `detectFormat`, `summarizeIssues`, `getCleanRows`, `getProblemRows`, `getActionOptions`, `formatIssueReport`, `searchRows`, `reviewData`, `DataProcessorError`.
  - `parseInput(teks, { format, fileName, delimiter, columnTypes })` → `{ format, delimiter?, columns, columnTypes, rows, issues, totalRows }`; format `auto|csv|json|lines`; CSV mendukung kutip, koma/kutip ganda/baris baru dalam sel, delimiter `, ; \t |`.
  - Baris: `{ rowIndex, raw, values, numbers }` — `raw` & `values` menyimpan data asli; `numbers` hanya berisi sel numerik valid.
  - Masalah data (`DataIssue`) tidak pernah menghapus/mengubah data: `empty_field`, `invalid_number`, `malformed_row`, `unparsed_format`; header kosong/ganda, baris rusak, kutip tak ditutup, JSON invalid/kosong, file hanya header semuanya dilaporkan.
  - Tipe kolom otomatis (numerik bila ada angka valid dan jumlahnya ≥ non-angka) atau dipaksa lewat `columnTypes`.
  - "Beritahu dulu": `getActionOptions` menawarkan `review_issues` / `process_valid_only` / `cancel` saat ada masalah, dan `formatIssueReport` menyusun teks laporan untuk chat.
  - `searchRows(rows, query, { fields, caseSensitive })` → `[{ row, rowIndex, matchedFields }]`.
  - `reviewData(result)` → kelengkapan, statistik per kolom (mean/median/kuartil/outlier IQR/histogram untuk numerik; nilai unik & top values untuk teks), ringkasan masalah, dan `interpretation` naratif berbahasa Indonesia.
  - Error (`DataProcessorError.code`): `INVALID_INPUT`, `EMPTY_INPUT`, `INVALID_OPTION`, `INVALID_DATA`, `INVALID_QUERY`.
- **Fase 3 (selesai, 2026-12-29):** `src/analyzer-viz.js` (22 tes) + `src/storage.js` (23 tes); total 104 tes lulus via `npm test`.
  - `analyzer-viz.js`: `buildSessionSummary(session)`, `buildMultiSessionSummary(sessions, { label, scope })`, `buildRoomSummary(room, selector)`, `closeSessionWithSummary(room, sessionId, { endedAt })` → `{ room, snapshot }`, `renderChartSvg(chartSpec, { width, height })` (SVG string murni, semua teks di-escape), `formatNumberId`, `AnalyzerError`.
    - Snapshot: `{ kind, version, scope, label, title, sessionCodes, generatedAt, entryCount, skippedEntryCount, rowCount, columnCount, review, charts }`.
    - Diagram: `donut` kelengkapan (`chart-completeness`) + maks. 4 diagram kolom `bar` (`chart-col-N`): histogram numerik / nilai tersering teks.
    - Konvensi entri sesi: `{ parsed }`, hasil `parseInput` langsung, `{ rawText, fileName? }`, atau string mentah; entri tak dikenal dilewati & dihitung di `skippedEntryCount`.
    - Penggabungan: kolom = gabungan; tipe kolom `number` hanya bila semua entri yang memuat kolom menandainya numerik; `rowIndex` masalah dipetakan ke indeks global.
    - `closeSessionWithSummary` memanggil `closeSession` session-engine dengan snapshot sebagai `summarySnapshot`; error selector/sesi dari session-engine diteruskan apa adanya.
    - Error (`AnalyzerError.code`): `INVALID_SESSION`, `INVALID_SESSIONS`, `INVALID_CHART`.
  - `storage.js`: `createStorage({ backend, key })` → `load()` (`status`: `ok|empty|repaired|corrupt|unavailable`, `state`, `warnings`), `save(state)` → `{ ok, error }`, `clear()`; `sanitizeState`, `createInitialState`, `STORAGE_KEY = 'data-sandbox-chat:v1'`.
    - `searchMessages(messages, query, { caseSensitive, kinds, sender, sessionCode, includePayload })` → `[{ message, matchedIn }]` untuk pencarian riwayat pesan + filter.
    - Ekspor: `rowsToCsv(rows, columns, { delimiter })`, `snapshotToJson(snapshot)`, `snapshotToMarkdown(snapshot)`, `normalizeFileName`, `downloadTextFile(fileName, content, { mimeType, document, urlApi })` (Blob + anchor sementara; `document`/`urlApi` dapat di-inject untuk tes).
    - Error (`StorageError.code`): `INVALID_DATA`, `INVALID_QUERY`, `INVALID_EXPORT`, `DOWNLOAD_UNAVAILABLE`.
- **Fase 4 (selesai, 2026-12-29):** `index.html`, `styles.css`, `src/app.js` (lapis murni + lapis DOM), `tests/app.test.js` (20 tes; total 124 tes lulus via `npm test`).
  - `src/app.js` lapis murni (dapat diimpor di Node tanpa DOM): `createRoomInState`, `selectRoomInState`, `deleteRoomInState`, `startSessionInState`, `closeActiveSessionInState`, `buildRoomVizInState`, `reviewScopeInState`, `ingestData`, `applyEntryAction`, `searchRoomData`, `bootstrapState`, `latestClosedSession`, `findEntry`, `findMessage`, `entryStatusOf`, `findEntryReviewSnapshot`, `buildChatMessage`, `formatDateTime`, `formatClock`, `describeError`, `SAMPLE_DATA`, `TOPIC_OPTIONS`, `AppError`.
    - `ingestData(state, { text, fileName, source, format, at })` → validasi & parsing dulu sebelum mutasi state; data bersih langsung `review` + diagram, data bermasalah hanya `issue_report` dengan opsi `review_issues` / `process_valid_only` / `cancel` (tidak pernah mengubah data asli); sesi aktif dibuat otomatis bila belum ada.
    - `applyEntryAction` menandai semua laporan masalah entri sebagai selesai (`resolved`, `action`, `resolvedAt`), menambah pesan review bila diproses, atau pesan pemberitahuan bila dibatalkan. Error (`AppError.code`): `NO_ROOM`, `ROOM_NOT_FOUND`, `NO_ACTIVE_SESSION`, `NO_SESSIONS`, `ENTRY_NOT_FOUND`, `INVALID_ACTION`.
    - `bootstrapState(storage)` memuat localStorage, menyemai room "Daftar Tugas" bila kosong, dan mengembalikan peringatan penyimpanan ke banner.
  - Lapis DOM (hanya aktif bila `document` tersedia): sidebar room + sesi (mulai/akhiri/klik sesi selesai untuk rangkuman), header dengan tombol Cari/Review/Rangkum, timeline bubble (chip status, pratinjau tabel, grid diagram SVG, tombol aksi laporan masalah, "Buka detail"), composer teks + unggah file (CSV/TSV/JSON/TXT) dengan `Ctrl+Enter`, toast, banner peringatan penyimpanan.
  - `#detail-modal` bertab: entri data → Tabel Data (tabel penuh, sorotan baris/kolom bermasalah), Masalah Data, Review & Diagram; rangkuman → Ringkasan & Diagram (diagram diperbesar + metrik), Statistik Kolom, Masalah Data. Footer unduh CSV asli/valid, Markdown, JSON.
  - Dialog serbaguna: buat room (topik bawaan/kustom), konfirmasi hapus room & akhiri sesi, Rangkum & Visualisasi (semua / satu sesi / rentang), Olah Rentang Sesi (`S-01..S-03`), Unduh Data (CSV asli/valid per entri + rangkuman Markdown/JSON), Cari Data & Pesan (pesan via `searchMessages`, baris via `searchRoomData`; klik hasil melompat ke pesan atau membuka tabel dengan baris tersorot).
  - EasyTouch: tombol bulat putih mengambang di pojok kanan bawah dengan 6 aksi cepat (Mulai/Akhiri Sesi, Cari Data, Review & Interpretasi, Rangkum & Visualisasi, Olah Rentang Sesi, Unduh Data); `Escape`/klik luar menutup menu, fokus kembali ke tombol.
  - Responsif desktop 860–1920+ px: sidebar menyusut bertahap, composer menyisakan lajur kanan untuk EasyTouch, `overflow` horizontal dihindari; diverifikasi di browser in-app (lebar 912 px) untuk alur bersih, bermasalah (proses baris valid & batal), unggah file, akhiri sesi, rentang sesi, cari + lompat sorotan, unduh CSV/Markdown, kelola room, dan persistensi setelah reload.
- **Fase 5 (selesai, 2026-12-29):** Verifikasi SDD & *upgradability polish* — total **139 tes lulus** via `npm test` (124 tes lama + 10 tes integrasi + 5 tes server).
  - `tests/integration.test.js` (10 tes lintas modul, tanpa DOM): alur end-to-end `REQ.md` §3 (data bersih → bermasalah diproses valid → dibatalkan → tutup sesi → simpan/muat ulang → cari pesan & baris → ekspor CSV asli/valid, Markdown, JSON → rangkum ulang); sesi berurutan `S-01..S-04` dan seleksi semua/satu/rentang; `reviewScopeInState`; edge case input (kosong/gagal tidak mengubah state, JSON objek/array, baris teks, file, JSON rusak hanya bisa ditinjau/dibatalkan); dua entri bermasalah tidak saling memengaruhi; isolasi room + hapus room terakhir + tanpa room aktif; sesi kosong ditutup dengan snapshot aman; pemulihan storage korup/parsial & backend error (NFR-03).
  - `scripts/serve.js` + `tests/serve.test.js` (5 tes) + `package.json` (`npm start` → http://localhost:4187, `npm start -- <port>`, `engines.node >= 20`, deskripsi diperbaiki): server statis lokal tanpa dependensi; menolak path traversal (403), metode selain GET/HEAD (405), 404 ramah, `Content-Type` + `X-Content-Type-Options: nosniff`, pesan jelas bila port terpakai.
  - `README.md`: cara menjalankan, daftar fitur per FR, alur singkat, peta modul & aturan arsitektur, model data & penyimpanan, panduan *upgrade* (topik, format input, diagram, ekspor, field state), pengujian, dan batasan saat ini.
  - Perbaikan UX dari verifikasi: bila file sedang menunggu dikirim tetapi pengguna sudah mengetik teks di kotak pesan, file tetap dikirim lebih dulu dan teks **tidak lagi terhapus** (tetap di kotak pesan + toast mengingatkan untuk klik Kirim lagi); `resetComposer({ keepText })`.
  - Verifikasi browser (lebar 912 px, via `npm start`): JSON rusak → laporan hanya dengan opsi *Tinjau laporan* + *Batalkan*; sesi kosong diakhiri → `summary_viz` 0 baris dan modal detail aman (Diagram 0, statistik & masalah kosong); hapus room terakhir → state "Belum ada room" dengan seluruh kontrol nonaktif dan tombol *+ Buat Room Pertama*; buat room "Kalori Harian" + unggah `menu.json` → review + diagram; teks tertahan saat kirim file lalu terkirim pada klik berikutnya; persistensi setelah reload; **0 error konsol**.
