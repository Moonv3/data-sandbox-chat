# REQ.md — Kebutuhan Proyek & Kriteria Penerimaan (SDD)

## 1. Kebutuhan Fungsional (FR)
- **FR-01 (Manajemen Room & Topik):** Pengguna dapat membuat, memilih, dan mengelola room berdasarkan jenis data/aktivitas (daftar tugas, kalori harian, to-do selesai, dll.).
- **FR-02 (Sesi Berkode Unik & Rentang Sesi):** Pengguna dapat memulai dan mengakhiri sesi di dalam room; setiap sesi mendapat kode unik berurutan (`S-01`, `S-02`, ...), dan pengguna dapat memilih satu sesi, semua sesi, atau rentang kode sesi untuk diolah/divisualisasikan.
- **FR-03 (Input Teks & Upload File):** Pengguna dapat mengetik/menempelkan data di chat maupun mengunggah file data.
- **FR-04 (Lapor Masalah Data Dulu):** Sistem mendeteksi anomali/kekosongan/format bermasalah dan melaporkannya terlebih dahulu tanpa memodifikasi data secara diam-diam.
- **FR-05 (Cari, Review & Interpretasi):** Pengguna dapat mencari data/pesan dalam room serta meminta review data lengkap dengan interpretasi yang jelas.
- **FR-06 (Rangkuman & Visualisasi Akhir Sesi):** Mengakhiri sesi otomatis menghasilkan rangkuman data dan visualisasi/diagram; visualisasi juga tersedia untuk hasil analisis dan rentang sesi.
- **FR-07 (Ringkasan + Buka Detail):** Hasil di chat tampil ringkas bersama visualisasi, dengan tombol untuk membuka tampilan detail penuh.
- **FR-08 (Floating Shortcut Button - EasyTouch Style):** Tombol bulat putih mengambang di pojok layar untuk akses cepat ke perintah-perintah utama.
- **FR-09 (Pencarian Pesan & Download Hasil):** Fitur cari riwayat/hasil di room serta unduh hasil olahan ke file.

## 2. Kebutuhan Non-Fungsional (NFR)
- **NFR-01 (Arsitektur Modular & Upgradable):** Logika sesi, pengolahan/validasi data, analisis/visualisasi, penyimpanan/unduh, dan UI dipisah ke modul masing-masing.
- **NFR-02 (Hemat Konteks / Token SDD):** Setiap fase di OpenCode menargetkan cakupan modul yang terbatas dan jelas.
- **NFR-03 (Ketahanan Penyimpanan Lokal):** Penyimpanan di `localStorage` menangani data kosong atau korup tanpa membuat aplikasi crash.
- **NFR-04 (Fokus Desktop):** Tata letak dioptimalkan untuk layar laptop/desktop.

## 3. Acceptance Criteria (Kriteria Selesai MVP)
1. Room dan sesi berkode unik (`S-01`, dst.) dapat dibuat, diakhiri, dan difilter per sesi maupun rentang kode sesi.
2. Input teks dan upload file terbaca; data bermasalah dilaporkan terlebih dahulu sebelum aksi lanjutan.
3. Mengakhiri sesi memunculkan rangkuman dan visualisasi di chat, dan tombol buka detail menampilkan data lengkap.
4. Tombol *shortcut* bulat di pojok layar berfungsi untuk memicu aksi utama.
5. Pencarian pesan/data dalam room dan unduh file hasil berjalan tanpa error.
6. Seluruh kode modular dan siap dikembangkan pada fase berikutnya.
