# Chat-Based Data Processing Sandbox

Aplikasi *sandbox* pengolahan data berbasis antarmuka chat untuk layar laptop/desktop — lokal, gratis, tanpa dependensi eksternal, dan modular. Setiap **room** mewakili satu jenis data/aktivitas (mis. *Daftar Tugas*, *Kalori Harian*), dengan siklus kerja **collecting → processing → analysis → interpretation**.

Spesifikasi lengkap ada di [`SPEC.md`](SPEC.md) dan [`REQ.md`](REQ.md); status pengerjaan per fase di [`PROGRESS.md`](PROGRESS.md); panduan kerja agent di [`AGENTS.md`](AGENTS.md).

## Menjalankan

Prasyarat: Node.js 20+ (dikembangkan pada Node 23.10). Tidak ada `npm install` — semuanya modul bawaan.

```powershell
npm start              # http://localhost:4187
npm start -- 5000      # port lain
npm test               # seluruh tes (node --test)
```

`npm start` menjalankan server statis lokal `scripts/serve.js` (hanya mendengarkan di `127.0.0.1`). Aplikasi berupa berkas statis ES modules, jadi server HTTP apa pun yang menyajikan folder proyek juga bisa dipakai. Data tersimpan di `localStorage` browser dengan kunci `data-sandbox-chat:v1`.

## Fitur

- **Room & topik (FR-01):** buat, pilih, hapus room; topik bawaan (Daftar Tugas, Kalori Harian, To-Do Selesai) atau topik kustom.
- **Sesi berkode unik (FR-02):** mulai/akhiri sesi; kode berurutan `S-01`, `S-02`, … dan tidak dipakai ulang. Pilih **semua sesi**, **satu sesi**, atau **rentang** (`S-01..S-03`).
- **Input teks & file (FR-03):** tempel/ketik CSV, TSV, JSON, atau baris teks, atau unggah file (maks. 8 MB). `Ctrl+Enter` mengirim.
- **"Beritahu dulu" (FR-04):** data bermasalah (sel kosong, bukan angka, baris rusak, format tak terbaca) tidak diubah/dihapus diam-diam. Sistem mengirim laporan masalah dengan pilihan *Tinjau laporan*, *Proses baris valid*, atau *Batalkan*; data asli selalu tersimpan apa adanya.
- **Cari, review & interpretasi (FR-05):** cari pesan dan baris data di room (klik hasil untuk melompat ke pesan atau membuka tabel dengan baris tersorot); review berisi kelengkapan, statistik kolom, dan interpretasi naratif.
- **Rangkuman & visualisasi (FR-06):** mengakhiri sesi otomatis menghasilkan `summary_viz` (rangkuman + diagram SVG) di chat; tersedia juga untuk satu sesi, semua sesi tertutup, dan rentang sesi.
- **Ringkasan + detail (FR-07):** bubble chat menampilkan ringkasan + diagram; tombol *Buka detail* membuka modal bertab (tabel penuh dengan sorotan masalah, masalah data, statistik kolom, diagram diperbesar).
- **EasyTouch (FR-08):** tombol bulat putih mengambang di pojok kanan bawah dengan 6 aksi cepat: Mulai/Akhiri Sesi, Cari Data, Review & Interpretasi, Rangkum & Visualisasi, Olah Rentang Sesi, Unduh Data. `Esc` menutup menu/dialog/modal.
- **Cari riwayat & unduh (FR-09):** unduh CSV data asli, CSV baris valid, rangkuman Markdown, dan JSON.

## Alur Singkat

1. Pilih room (room contoh *Daftar Tugas* tersedia saat pertama kali dibuka) atau buat room baru.
2. Kirim data di kotak chat atau unggah file — bila belum ada sesi aktif, sesi dibuat otomatis.
3. Data bersih langsung mendapat review + diagram. Data bermasalah mendapat laporan masalah lebih dulu; pilih tindakan di bubble laporan (atau lewat *Lihat detail*).
4. Akhiri sesi lewat tombol sidebar/EasyTouch untuk mendapat rangkuman + diagram; klik sesi selesai di sidebar untuk membuka rangkumannya lagi.
5. Gunakan *Cari Data* untuk menelusuri pesan/baris, dan *Unduh Data* untuk mengekspor hasil.

## Struktur Proyek

| Berkas | Tanggung jawab |
| --- | --- |
| `index.html` | Kerangka UI: sidebar room/sesi, header, timeline chat, composer, EasyTouch, modal detail, dialog, toast. |
| `styles.css` | Gaya desktop-first (sidebar gelap, area chat terang), responsif 860–1920+ px. |
| `src/session-engine.js` | **Murni.** Room, sesi berkode unik, seleksi sesi (`all` / tunggal / rentang). |
| `src/data-processor.js` | **Murni.** Deteksi format & parsing (CSV/TSV/JSON/lines), validasi & laporan masalah, aksi yang ditawarkan, pencarian baris, review + interpretasi. |
| `src/analyzer-viz.js` | **Murni.** Snapshot rangkuman sesi / lintas sesi / rentang, diagram SVG (`renderChartSvg`), penutupan sesi + rangkuman. |
| `src/storage.js` | **Murni.** Persistensi tahan-rusak (`sanitizeState`), pencarian pesan, ekspor CSV/Markdown/JSON, unduh file. |
| `src/app.js` | Lapis murni (command state, helper, `bootstrapState`) + lapis DOM (render, event, modal, dialog, EasyTouch) yang hanya aktif bila `document` ada. |
| `scripts/serve.js` | Server statis lokal tanpa dependensi (`npm start`). |
| `tests/*.test.js` | Tes per modul + `integration.test.js` (alur lintas modul) + `serve.test.js`. |

**Aturan arsitektur:** empat modul inti tidak boleh menyentuh DOM; seluruh manipulasi DOM hanya di `src/app.js`; data bermasalah tidak pernah diubah tanpa persetujuan pengguna.

## Model Data & Penyimpanan

- State: `{ version: 1, rooms: ChatRoom[], activeRoomId: string|null }`.
- `ChatRoom`: `{ id, title, topicType, sessions, messages, createdAt, nextSessionNumber }`.
- `Session`: `{ sessionId, code, roomId, status: 'active'|'closed', startedAt, endedAt, entries, summarySnapshot }`.
- `ChatMessage`: `{ id, roomId, sessionId, sessionCode, sender: 'user'|'system', kind: 'text'|'file'|'review'|'search'|'summary_viz'|'issue_report', content, payload, createdAt }`.
- Entri data di sesi: `{ id, createdAt, source, fileName, rawText, parsed, status: 'pending'|'processed'|'canceled', processMode, processingMessageId, issueMessageId, actionAt? }`.
- `localStorage` rusak/tidak tersedia tidak membuat aplikasi crash: state disanitasi, peringatan tampil di banner, dan aplikasi tetap berjalan (fallback memori).

## Panduan Upgrade

- **Topik baru:** tambahkan opsi di `TOPIC_OPTIONS` (`src/app.js`); label UI mengikuti otomatis. Topik kustom pengguna tidak dibatasi daftar ini.
- **Format input baru:** tambahkan deteksi di `detectFormat` dan parser di `src/data-processor.js` yang mengembalikan `{ columns, rows, issues }`; hasilnya otomatis mengalir ke validasi, laporan masalah, review, diagram, pencarian, dan ekspor.
- **Jenis diagram baru:** tambahkan `type` di `renderChartSvg` (`src/analyzer-viz.js`) beserta `charts` pada snapshot; UI chat & modal detail menampilkannya otomatis (grid memakai `renderChartSvg`).
- **Format ekspor baru:** tambahkan fungsi di `src/storage.js` lalu tombol di footer detail/dialog unduh (`src/app.js`).
- **Field state baru:** perbarui `sanitizeState` di `src/storage.js` agar data lama tetap terbaca dan field baru punya nilai default aman.
- **Kode error:** setiap modul memakai `code` stabil (mis. `INVALID_RANGE`, `EMPTY_INPUT`, `NO_ROOM`); `describeError` di `src/app.js` menampilkan pesannya ke pengguna.

## Pengujian

```powershell
npm test
```

- `tests/session-engine.test.js`, `tests/data-processor.test.js`, `tests/analyzer-viz.test.js`, `tests/storage.test.js` — tes unit modul inti.
- `tests/app.test.js` — lapis murni aplikasi.
- `tests/integration.test.js` — alur end-to-end sesuai kriteria penerimaan `REQ.md` §3 (room → sesi → data bersih/bermasalah → review → tutup sesi → reload → cari → ekspor) dan edge case.
- `tests/serve.test.js` — server statis `scripts/serve.js` (Content-Type, 404/405, path traversal).

## Batasan Saat Ini

- Satu pengiriman memproses satu sumber (file yang sedang menunggu dikirim lebih dulu; teks yang terlanjur diketik tetap disimpan di kotak pesan).
- Data tersimpan hanya di browser yang sama; belum ada sinkronisasi/ekspor-impor seluruh state.
- Ukuran file unggahan dibatasi 8 MB; untuk data lebih besar, pecah menjadi beberapa file.
- Fokus tata letak untuk layar laptop/desktop (≥ 860 px); belum dioptimalkan untuk ponsel.
