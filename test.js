// node --test
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { once } = require('node:events');

process.env.PORT = '0';
const proxy = require('./proxy.js');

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
    proxy.close();
  }
});
