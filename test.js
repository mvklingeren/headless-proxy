// node --test
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { once } = require('node:events');

process.env.PORT = '0';
const proxy = require('./proxy.js');
test.after(() => proxy.close());

test('runs the page JS, rejects non-http URLs', async () => {
  // "rendered" only exists once the script has run
  let headers;
  const site = http.createServer((req, res) => {
    headers = req.headers;
    res.end('<body><p>a &amp; b</p><a href="/x?p=1&amp;q=2">link</a><script>document.body.append("ren" + "dered " + navigator.webdriver)</script>');
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  if (!proxy.listening) await once(proxy, 'listening');
  const base = `http://127.0.0.1:${proxy.address().port}/`;
  try {
    const ok = await fetch(`${base}http://127.0.0.1:${site.address().port}/`);
    assert.strictEqual(ok.status, 200);
    assert.match(await ok.text(), /rendered/);
    assert.match(headers['user-agent'], / Chrome\/\d+\.0\.0\.0 /);
    assert.match(headers['sec-ch-ua'], /"Google Chrome"/);
    assert.doesNotMatch(headers['sec-ch-ua'], /Headless/);
    const origin = `http://127.0.0.1:${site.address().port}`;
    const text = await (await fetch(`${base}text/${origin}/`)).text();
    assert.strictEqual(text, `a & b\n[link](${origin}/x?p=1&q=2)rendered false\n`);
    assert.strictEqual((await fetch(`${base}file:///etc/passwd`)).status, 400);
    assert.strictEqual((await fetch(`${base}text/file:///etc/passwd`)).status, 400);
    assert.strictEqual((await fetch(`${base}manual/file:///etc/passwd`)).status, 400);
    assert.strictEqual((await fetch(`${base}ready/${origin}/`)).status, 404);
    assert.strictEqual((await fetch(`${base}nonsense`)).status, 400);
  } finally {
    site.close();
  }
});

test('returns the file when the URL, or a script on the page, downloads', async () => {
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xff, 0xfe]);
  const site = http.createServer((req, res) => {
    if (req.url === '/file') res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename*=UTF-8''%C3%A9%20b.zip` }).end(bytes);
    else if (req.url === '/cut') res.writeHead(200, { 'content-type': 'application/zip', 'content-length': 9 }).write(bytes, () => res.destroy());
    else res.writeHead(200, { 'content-type': 'text/html' }).end('<p>starts soon</p><script>setTimeout(() => location = "/file", 5000)</script>');
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = `http://127.0.0.1:${site.address().port}`;
  const base = `http://127.0.0.1:${proxy.address().port}/`;
  try {
    for (const path of ['file', 'page']) {
      const res = await fetch(`${base}${origin}/${path}`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('content-disposition'), 'attachment; filename="_ b.zip"');
      assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), bytes);
    }
    assert.strictEqual((await fetch(`${base}${origin}/cut`)).status, 502);
  } finally {
    site.close();
  }
});
