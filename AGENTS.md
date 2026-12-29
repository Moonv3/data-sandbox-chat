# AGENTS.md — Panduan Kerja Agent (SDD)

## Sumber Kebenaran
- Selalu rujuk `SPEC.md` dan `REQ.md` sebelum menulis atau mengubah kode.
- Perbarui status fase di `PROGRESS.md` saat satu fase selesai.

## Disiplin Sesi & Token
- Fokus hanya pada file dan modul milik **Fase Aktif** di `PROGRESS.md`.
- Jangan membaca file yang tidak berkaitan dengan fase berjalan jika tidak diperlukan.
- Hindari perubahan besar di luar cakupan fase kecuali diminta secara eksplisit.

## Kualitas Kode & Modularitas
- Pisahkan logika inti (`session-engine.js`, `data-processor.js`, `analyzer-viz.js`, `storage.js`) dari manipulasi DOM (`app.js`).
- Pastikan tidak ada mutasi diam-diam pada data bermasalah; selalu laporkan isu data secara terstruktur.
- Jaga fungsi tetap bersih, terdokumentasi ringkas, dan mudah di-*upgrade*.
