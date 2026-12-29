# SPEC.md — Chat-Based Data Processing Sandbox

## 1. Tujuan & Gambaran Umum
Membangun aplikasi *sandbox* pengolahan data berbasis antarmuka *chat* (seperti ruang obrolan terstruktur) di layar **laptop/desktop** secara lokal, gratis, dan modular.
- Setiap **room** mewakili satu jenis data atau aktivitas (misalnya: *Daftar Tugas*, *Daftar Kalori Harian*, *To-Do List Selesai*).
- Alur kerja mengikuti siklus *collecting → processing → analysis → interpretation*, dengan penekanan kuat pada **interpretasi melalui visualisasi/diagram** serta **review** data yang jelas.
- Dirancang dengan pendekatan **Spec-Driven Development (SDD)** agar mudah dikerjakan bertahap per fase di OpenCode dan mudah di-*upgrade*.

## 2. Model Data
### 2.1 Room (`ChatRoom`)
- `id`: string unik
- `title`: string nama room
- `topicType`: string jenis data/aktivitas (misal: `"tasks"`, `"calories"`, `"completed_todo"`, `"custom"`)
- `sessions`: array objek `Session`
- `messages`: array objek `ChatMessage`
- `createdAt`: string timestamp ISO

### 2.2 Sesi (`Session`)
Di dalam satu room, pengguna dapat membuka dan menutup sesi kerja:
- `sessionId`: string internal unik
- `code`: string kode unik sesi yang mudah dibaca dan dirujuk (misal: `"S-01"`, `"S-02"`, `"S-03"`)
- `roomId`: string id room induk
- `status`: `"active" | "closed"`
- `startedAt`: string timestamp mulai
- `endedAt`: string | null timestamp selesai
- `entries`: array data mentah/terolah yang masuk selama sesi berlangsung
- `summarySnapshot`: objek | null ringkasan & konfigurasi visualisasi otomatis saat sesi ditutup

### 2.3 Pesan (`ChatMessage`)
- `id`: string unik
- `roomId`: string id room
- `sessionId`: string | null kode/id sesi terkait
- `sessionCode`: string | null (misal `"S-01"`)
- `sender`: `"user" | "system"`
- `kind`: `"text" | "file" | "review" | "search" | "summary_viz" | "issue_report"`
- `content`: string teks pesan atau penjelasan interpretasi
- `payload`: objek | null data terstruktur (ringkasan metrik, daftar baris, spesifikasi diagram, atau daftar anomali)
- `createdAt`: string timestamp

### 2.4 Catatan Masalah Data (`DataIssue`)
- `rowIndex`: number | null
- `field`: string | null
- `issueType`: `"empty_field" | "invalid_number" | "malformed_row" | "unparsed_format"`
- `rawValue`: unknown
- `message`: string penjelasan masalah yang jelas bagi pengguna

## 3. Aturan Bisnis & Alur Utama
1. **Input Data:**
   - Pengguna dapat mengirim teks langsung di kotak chat atau mengunggah file (misal CSV, JSON, atau teks baris/log).
   - Sistem mengurai data dan mengumpulkan catatan masuk ke sesi yang sedang aktif (jika belum ada sesi aktif, sistem dapat membuatkan sesi baru atau memberi info jelas).
2. **Deteksi Masalah ("Beritahu Dulu"):**
   - Jika ditemukan nilai kosong, format tidak sesuai, atau baris rusak, sistem **tidak mengubah/menghapus data secara diam-diam**.
   - Sistem mengirimkan laporan masalah (`issue_report`) dan menampilkan opsi/arahan tindakan sebelum data diproses lebih lanjut atau diunduh.
3. **Pencarian, Review & Interpretasi:**
   - Mendukung pencarian data/pesan berdasarkan kata kunci atau filter di dalam room.
   - Menghasilkan **review** data (kondisi kelengkapan, pola/distribusi, nilai menonjol) disertai **interpretasi** naratif yang mudah dipahami.
4. **Siklus Sesi & Rangkuman Visual Saat Berakhir:**
   - Saat sesi **diakhiri** (`closeSession`), sistem otomatis membuat rangkuman sesi tersebut dan menghasilkan **visualisasi (diagram/grafik)** sebagai bagian dari interpretasi hasil sesi.
   - Tersedia fitur **gabung & visualisasi lintas sesi** (seluruh sesi di room atau **rentang kode sesi**, misalnya `S-01` s.d. `S-03`).
5. **Tampilan Pesan & Modal Detail:**
   - Di timeline chat, hasil olahan tampil sebagai **ringkasan + visualisasi** (`summary_viz` / `review`), dilengkapi tombol untuk membuka **tampilan detail penuh** (tabel lengkap, rincian baris, atau grafik diperbesar) di modal/panel samping.
6. **Tombol Shortcut Mengambang (Konsep *EasyTouch*):**
   - Tombol bulat putih mengambang di pojok layar desktop yang membuka menu aksi cepat: mulai/akhiri sesi, cari data, review & interpretasi, rangkum & visualisasi, olah rentang sesi (`S-xx..S-yy`), dan unduh data.
7. **Pencarian Riwayat & Unduh File:**
   - Pengguna dapat mencari pesan/hasil lama di dalam room.
   - Pengguna dapat mengunduh (*download*) data/ringkasan hasil olahan ke file lokal.

## 4. Fokus Perangkat & Gaya Visual
- Dirancang utama untuk **layar laptop/desktop** (ruang kerja terbagi rapi antara daftar room/sesi, area chat + visualisasi, dan panel/modal detail).
- Gaya visual bersih, terstruktur, dan kontrasnya nyaman dibaca dalam sesi kerja panjang.
