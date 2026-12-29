#!/usr/bin/env node
/**
 * scripts/serve.js — Server statis lokal tanpa dependensi (hanya modul bawaan Node).
 *
 * Aplikasi ini berupa berkas statis (ES modules) sehingga cukup dijalankan
 * lewat server HTTP biasa agar `import` dapat dimuat browser.
 *
 * Pemakaian:
 *   npm start                → http://localhost:4187
 *   npm start -- 5000        → port lain
 *   PORT=5000 npm start      → port lewat variabel lingkungan
 *
 * Server hanya mendengarkan di 127.0.0.1 (lokal) dan menolak akses ke luar
 * folder proyek.
 */

import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Akar proyek = folder induk dari `scripts/`. */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PORT = 4187;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

/** Content-Type berdasarkan ekstensi berkas; default teks biasa. */
export function contentTypeFor(filePath) {
  const ext = path.extname(String(filePath)).toLowerCase();
  return MIME_TYPES[ext] ?? 'text/plain; charset=utf-8';
}

/**
 * Memetakan URL permintaan ke path berkas di dalam `root`.
 * Mengembalikan `null` bila URL tidak valid atau mencoba keluar dari `root`
 * (path traversal, byte NUL, dsb.).
 */
export function resolveRequestPath(root, requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? '/', 'http://localhost').pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const base = path.resolve(root);
  const target = path.resolve(base, `.${pathname}`);
  const baseWithSep = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  if (target !== base && !target.startsWith(baseWithSep)) return null;
  return target;
}

function sendText(res, status, message, extraHeaders = {}) {
  const body = Buffer.from(message, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Membuat server HTTP statis (belum mendengarkan port).
 * @param {{ root?: string }} [options]
 */
export function createStaticServer({ root = PROJECT_ROOT } = {}) {
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Metode tidak didukung. Gunakan GET atau HEAD.', { Allow: 'GET, HEAD' });
      return;
    }

    const filePath = resolveRequestPath(root, req.url);
    if (!filePath) {
      sendText(res, 403, 'Akses ditolak.');
      return;
    }

    let info = null;
    try {
      info = await stat(filePath);
    } catch {
      info = null;
    }
    if (!info || !info.isFile()) {
      sendText(res, 404, 'Berkas tidak ditemukan.');
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentTypeFor(filePath),
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }

    const stream = createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) sendText(res, 500, 'Gagal membaca berkas.');
      else res.destroy();
    });
    stream.pipe(res);
  });
  return server;
}

/**
 * Menjalankan server statis dan menunggu sampai siap.
 * @param {{ root?: string, port?: number, host?: string }} [options]
 * @returns {Promise<{ server: import('node:http').Server, port: number, url: string }>}
 */
export function startServer({ root = PROJECT_ROOT, port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
  const server = createStaticServer({ root });
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      const actualPort = address && typeof address === 'object' ? address.port : port;
      resolve({ server, port: actualPort, url: `http://localhost:${actualPort}` });
    });
  });
}

const isDirectRun =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const rawPort = process.argv[2] ?? process.env.PORT ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Port tidak valid: "${rawPort}". Gunakan angka 0–65535, misalnya: npm start -- 4188`);
    process.exit(1);
  }
  startServer({ port })
    .then(({ server, url }) => {
      console.log(`Data Sandbox berjalan di ${url}`);
      console.log('Tekan Ctrl+C untuk menghentikan server.');
      const stop = () => {
        server.close(() => process.exit(0));
        server.closeAllConnections?.();
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((error) => {
      if (error?.code === 'EADDRINUSE') {
        console.error(`Port ${port} sudah dipakai aplikasi lain. Coba: npm start -- ${port + 1}`);
      } else {
        console.error(`Gagal menjalankan server: ${error?.message ?? error}`);
      }
      process.exit(1);
    });
}
