#!/usr/bin/env node
// Rendering proxy: returns a page's DOM after its JavaScript ran, via chrome-headless-shell.
//   npx @puppeteer/browsers install chrome-headless-shell@stable --path .     (once, and again to update)
//   node proxy.js                                  (PORT=8080, CHROME=/path/to/chrome to override)
//   curl localhost:8080/https://example.com        rendered HTML
//   curl localhost:8080/text/https://example.com   readable text, links as [label](url) -- the one for agents
//   curl -x localhost:8080 http://example.com      (plain-http proxy mode; https needs the form above)
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { globSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

// Newest chrome-headless-shell installed next to this file; CHROME overrides.
const CHROME = process.env.CHROME ||
  globSync(join(__dirname, 'chrome-headless-shell/*/*/chrome-headless-shell')).sort().at(-1);
if (!CHROME) {
  console.error(`no browser: run  npx @puppeteer/browsers install chrome-headless-shell@stable --path ${__dirname}`);
  process.exit(1);
}

// The DOM of url after its JavaScript ran. Speaks CDP over a pipe: only CDP can change the client hints (sec-ch-ua).
async function render(url) {
  // Own profile per request: Chrome locks its profile dir, and the user's Chrome may be running.
  // shortcut: one Chrome launch per request (~1s each), keep one browser open when speed matters
  const profile = await mkdtemp(join(tmpdir(), 'head-proxy-'));
  const chrome = spawn(CHROME,
    // AutomationControlled off: navigator.webdriver reads false, as in a normal browser
    ['--headless', '--disable-gpu', '--disable-blink-features=AutomationControlled', '--remote-debugging-pipe', `--user-data-dir=${profile}`],
    { timeout: 60000, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = once(chrome, 'close');
  const [, , , input, output] = chrome.stdio;
  input.on('error', () => {}); // browser gone: 'close' reports it

  const pending = new Map();
  let id = 0, identity, expired;
  const budgetSpent = new Promise((resolve) => { expired = resolve; });
  const send = (method, params, sessionId) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  // Cross-site iframes and workers are targets of their own: each is held until it has the override too
  const disguise = (sessionId) => Promise.allSettled([
    send('Emulation.setUserAgentOverride', identity, sessionId),
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId),
    send('Runtime.runIfWaitingForDebugger', {}, sessionId),
  ]);
  let buffer = '';
  output.setEncoding('utf8').on('data', (chunk) => {
    const messages = (buffer + chunk).split('\0');
    buffer = messages.pop();
    for (const { id, result, error, method, params } of messages.map((m) => JSON.parse(m))) {
      if (error) pending.get(id)?.reject(new Error(error.message));
      else if (id) pending.get(id)?.resolve(result);
      else if (method === 'Target.attachedToTarget' && identity) disguise(params.sessionId);
      else if (method === 'Emulation.virtualTimeBudgetExpired') expired();
    }
  });

  const load = async () => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const navigate = async (url) => {
      const { errorText } = await send('Page.navigate', { url }, sessionId);
      if (errorText) throw new Error(errorText);
    };
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    // Any local file will do: userAgentData only exists in a secure context, which about:blank is not
    await navigate(pathToFileURL(__filename).href);
    // The browser's own identity with only the name changed, so versions and platform stay true
    identity = JSON.parse((await evaluate(`navigator.userAgentData.getHighEntropyValues(
      ['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'wow64'])
      .then((userAgentMetadata) => JSON.stringify({ userAgent: navigator.userAgent, userAgentMetadata }))`))
      .replace(/HeadlessChrome\/(\d+)[\d.]*/, 'Chrome/$1.0.0.0').replaceAll('HeadlessChrome', 'Google Chrome'));
    await disguise(sessionId);
    await navigate(url);
    // Fast-forwards timers, but waits for the network
    await send('Emulation.setVirtualTimePolicy', { policy: 'pauseIfNetworkFetchesPending', budget: 10000, maxVirtualTimeTaskStarvationCount: 9999 }, sessionId);
    await budgetSpent;
    return evaluate(`(document.doctype ? new XMLSerializer().serializeToString(document.doctype) + '\\n' : '') + document.documentElement.outerHTML + '\\n'`);
  };
  try {
    return await Promise.race([load(), closed.then(() => { throw new Error('browser exited or took over 60s'); })]);
  } finally {
    chrome.kill();
    closed.catch(() => {}).then(() => rm(profile, { recursive: true, force: true, maxRetries: 3 })).catch(() => {});
  }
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
  try {
    const html = await render(url.href);
    if (text) res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(toText(html, url));
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  } catch (err) {
    res.writeHead(502).end(`${err.message}\n`);
  }
});

// loopback only: this fetches any URL it is given
server.listen(process.env.PORT || 8080, '127.0.0.1', () =>
  console.error(`head-proxy on http://127.0.0.1:${server.address().port}`));

module.exports = server;
