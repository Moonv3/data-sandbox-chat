import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  PROJECT_ROOT,
  contentTypeFor,
  createStaticServer,
  resolveRequestPath,
  startServer,
} from '../scripts/serve.js';

async function withServer(fn) {
  const { server, url } = await startServer({ port: 0 });
  try {
    await fn(url);
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
}

// ---------------------------------------------------------------------------
// Fungsi murni
// ---------------------------------------------------------------------------

test('contentTypeFor memetakan ekstensi umum dan fallback teks', () => {
  assert.match(contentTypeFor('index.html'), /^text\/html/);
  assert.match(contentTypeFor('styles.css'), /^text\/css/);
  assert.match(contentTypeFor('src/app.js'), /^text\/javascript/);
  assert.match(contentTypeFor('data.json'), /^application\/json/);
  assert.equal(contentTypeFor('diagram.svg'), 'image/svg+xml');
  assert.match(contentTypeFor('tanpa-ekstensi'), /^text\/plain/);
});

test('resolveRequestPath memetakan "/" ke index.html dan menolak path traversal', () => {
  const root = PROJECT_ROOT;
  assert.equal(resolveRequestPath(root, '/'), path.join(root, 'index.html'));
  assert.equal(resolveRequestPath(root, '/index.html?x=1'), path.join(root, 'index.html'));
  assert.equal(resolveRequestPath(root, '/src/app.js'), path.join(root, 'src', 'app.js'));
  assert.equal(resolveRequestPath(root, ''), path.join(root, 'index.html'));

  // Keluar dari akar proyek harus ditolak (null).
  assert.equal(resolveRequestPath(root, '/..%2fpackage.json'), null);
  assert.equal(resolveRequestPath(root, '/%2e%2e%2f%2e%2e%2frahasia.txt'), null);
  assert.equal(resolveRequestPath(root, '/src/..%2f..%2f..%2frahasia.txt'), null);
  assert.equal(resolveRequestPath(root, '/%00.txt'), null);
  assert.equal(resolveRequestPath(root, '/%E0%A4%A'), null);
  // Segmen ".." polos dinormalisasi URL ke dalam root, bukan jalan keluar.
  assert.ok(resolveRequestPath(root, '/%2e%2e/%2e%2e/rahasia.txt').startsWith(root + path.sep));
});

// ---------------------------------------------------------------------------
// Server HTTP
// ---------------------------------------------------------------------------

test('server statis menyajikan index.html, CSS, dan modul JS dengan Content-Type benar', async () => {
  await withServer(async (url) => {
    const home = await fetch(`${url}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /^text\/html/);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    const html = await home.text();
    assert.ok(html.includes('id="message-list"'));
    assert.ok(html.includes('type="module"'));

    const css = await fetch(`${url}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /^text\/css/);
    assert.ok((await css.text()).includes('.easytouch'));

    const app = await fetch(`${url}/src/app.js`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-type'), /^text\/javascript/);
    assert.ok((await app.text()).includes('export function initApp'));

    // Query string diabaikan saat memetakan berkas.
    const withQuery = await fetch(`${url}/index.html?v=1`);
    assert.equal(withQuery.status, 200);
  });
});

test('server statis: 404 untuk berkas tidak ada, 405 untuk metode selain GET/HEAD, HEAD tanpa body', async () => {
  await withServer(async (url) => {
    const missing = await fetch(`${url}/tidak-ada.txt`);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /tidak ditemukan/i);

    const folder = await fetch(`${url}/src`);
    assert.equal(folder.status, 404);

    const post = await fetch(`${url}/`, { method: 'POST', body: 'x' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    await post.text();

    const head = await fetch(`${url}/index.html`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.match(head.headers.get('content-type'), /^text\/html/);
    assert.equal(await head.text(), '');
  });
});

test('server statis menolak upaya path traversal tanpa membocorkan berkas proyek', async () => {
  await withServer(async (url) => {
    const raw = await fetch(`${url}/..%2fpackage.json`);
    assert.equal(raw.status, 403);
    assert.ok(!(await raw.text()).includes('data-sandbox-chat'));
  });
});

test('createStaticServer berupa http.Server dan startServer memilih port acak saat port 0', async () => {
  const probe = createStaticServer();
  assert.equal(typeof probe.listen, 'function');
  assert.equal(typeof probe.close, 'function');
  await new Promise((resolve) => probe.close(resolve));

  const { server, port, url } = await startServer({ port: 0 });
  try {
    assert.ok(Number.isInteger(port) && port > 0);
    assert.equal(url, `http://localhost:${port}`);
    const res = await fetch(`${url}/README.md`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/markdown/);
    assert.ok((await res.text()).includes('npm start'));
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});
