#!/usr/bin/env node
// Rendering proxy: returns a page's DOM after its JavaScript ran, via chrome-headless-shell.
//   npx @puppeteer/browsers install chrome-headless-shell@stable --path .     (once, and again to update)
//   node proxy.js                                  (PORT=8080, CHROME=/path/to/chrome to override)
//   curl localhost:8080/https://example.com        rendered HTML
//   curl localhost:8080/text/https://example.com   readable text, links as [label](url) -- the one for agents
//   curl -x localhost:8080 http://example.com      (plain-http proxy mode; https needs the form above)
const http = require('node:http');
const { execFile } = require('node:child_process');
const { globSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// Newest chrome-headless-shell installed next to this file; CHROME overrides.
const CHROME = process.env.CHROME ||
  globSync(join(__dirname, 'chrome-headless-shell/*/*/chrome-headless-shell')).sort().at(-1);
if (!CHROME) {
  console.error(`no browser: run  npx @puppeteer/browsers install chrome-headless-shell@stable --path ${__dirname}`);
  process.exit(1);
}

// shortcut: regex tag-stripping, not the browser's innerText; read it over CDP (Runtime.evaluate) if pages come out mangled
const toText = (html, base) => html
  .replace(/<!--[\s\S]*?-->|<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, '')
  .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (all, href, text) => {
    try { return `[${text}](${new URL(href.replace(/&amp;/g, '&'), base)})`; } catch { return text; }
  })
  .replace(/<\/(p|div|li|tr|h\d|title|section|article|header|footer)>|<br\b[^>]*>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim() + '\n';

const server = http.createServer(async (req, res) => {
  const [, text, target] = req.url.match(/^\/?(text\/)?(.*)/);
  let url;
  try { url = new URL(target); } catch {}
  // http(s) only: file:// and friends would hand out local files
  if (!url || !/^https?:$/.test(url.protocol)) {
    res.writeHead(400).end('usage: curl localhost:PORT/https://example.com\n');
    return;
  }
  // Own profile per request: Chrome locks its profile dir, and the user's Chrome may be running.
  // shortcut: one Chrome launch per request (~1s each), keep one browser open over CDP when speed matters
  const profile = await mkdtemp(join(tmpdir(), 'head-proxy-'));
  execFile(CHROME,
    // AutomationControlled off: navigator.webdriver reads false, as in a normal browser
    ['--headless', '--disable-gpu', '--disable-blink-features=AutomationControlled', '--virtual-time-budget=10000',`--user-data-dir=${profile}`, '--dump-dom', url.href],
    { timeout: 60000, maxBuffer: 64 << 20 },
    (err, stdout) => {
      rm(profile, { recursive: true, force: true });
      if (err) res.writeHead(502).end(`${err.message}\n`);
      else if (text) res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(toText(stdout, url));
      else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(stdout);
    });
});

// loopback only: this fetches any URL it is given
server.listen(process.env.PORT || 8080, '127.0.0.1', () =>
  console.error(`head-proxy on http://127.0.0.1:${server.address().port}`));

module.exports = server;
