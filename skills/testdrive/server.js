#!/usr/bin/env node
// Serves a testdrive run: page.html, steps.json, results.json, media/ and prepared files/. Exits on finish; --check only validates steps.json.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const SAFE_NAME = /^[\w-][\w.-]*$/; // no slashes, no leading dot: blocks traversal and hidden files
const fail = (msg) => {
  console.error('testdrive: ' + msg);
  process.exit(1);
};

if (!process.argv[2]) fail('usage: node server.js <run dir> [--no-open | --check]');
const runDir = path.resolve(process.argv[2]);
const runName = path.basename(runDir);
const noOpen = process.argv.includes('--no-open');

let steps;
try {
  steps = JSON.parse(fs.readFileSync(path.join(runDir, 'steps.json'), 'utf8'));
} catch (e) {
  fail('cannot read steps.json: ' + e.message);
}
// steps.json is generated: reject what the page would render wrong, so it gets rewritten.
function invalid(data) {
  if (!data || typeof data !== 'object') return 'steps.json must be an object';
  if (!Array.isArray(data.scenarios) || !data.scenarios.length) return 'steps.json has no scenarios';
  const seen = new Set();
  const isHttp = (u) => u === undefined || /^https?:\/\//i.test(u); // a javascript: or file: link must never reach the page
  for (const [i, sc] of data.scenarios.entries()) {
    if (!sc || !Array.isArray(sc.steps) || !sc.steps.length) return `scenario ${i + 1} has no steps`;
    for (const st of sc.steps) {
      if (!st || typeof st.id !== 'string' || !/^[A-Za-z0-9-]+$/.test(st.id)) return `bad step id ${JSON.stringify(st?.id)}: use letters, digits and -`;
      if (seen.has(st.id)) return `duplicate step id ${st.id}`;
      seen.add(st.id);
      if (typeof st.do !== 'string' || typeof st.expect !== 'string') return `step ${st.id} needs "do" and "expect" text`;
      if (!isHttp(st.url)) return `step ${st.id} url must start with http:// or https://`;
      const bad = st.previous === undefined ? null : invalidPrevious(st.previous);
      if (bad) return `step ${st.id} previous: ${bad}`;
    }
  }
  if (data.prepared === undefined) return;
  if (!Array.isArray(data.prepared)) return 'prepared must be an array';
  for (const item of data.prepared) {
    if (!item || typeof item.label !== 'string') return 'every prepared item needs a label';
    if (!isHttp(item.url)) return `prepared "${item.label}": url must start with http:// or https://`;
    if (item.file === undefined) continue;
    const bad = invalidFile(item.file);
    if (bad) return `prepared ${bad}`;
  }
}
const invalidFile = (name) => typeof name !== 'string' || !SAFE_NAME.test(name) ? `file ${JSON.stringify(name)} must be a plain name inside files/`
  : !fs.existsSync(path.join(runDir, 'files', name)) ? `file ${name} is missing from files/` : null;
// What a recheck run carries over from the run it repeats.
function invalidPrevious(p) {
  if (!p || typeof p !== 'object') return 'must be an object';
  if (!['pass', 'issue', 'fail', 'skip'].includes(p.status)) return `bad status ${JSON.stringify(p.status)}`;
  if (p.comment !== undefined && typeof p.comment !== 'string') return 'comment must be text';
  if (p.media === undefined) return null;
  if (!Array.isArray(p.media)) return 'media must be an array of names inside files/';
  for (const name of p.media) { const bad = invalidFile(name); if (bad) return bad; }
  return null;
}
const problem = invalid(steps);
if (problem) fail(problem);
if (process.argv.includes('--check')) {
  // Lets whoever wrote steps.json verify it before a server starts.
  const count = steps.scenarios.reduce((n, sc) => n + sc.steps.length, 0);
  console.log(`testdrive: ok, ${steps.scenarios.length} scenarios, ${count} steps`);
  if (count > 25) console.log(`testdrive: warning: ${count} steps; a person tires after about 25, so merge or cut the least useful`);
  process.exit(0);
}

// Only inside .testdrive/: a run dir elsewhere must not hide its parent folder from git.
const gitignore = path.join(runDir, '..', '.gitignore');
if (path.basename(path.dirname(runDir)) === '.testdrive' && !fs.existsSync(gitignore)) fs.writeFileSync(gitignore, '*\n');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};
let port, finished = false;

function send(res, code, body = '', type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

// The page gets a CSP. Attached and prepared files are never rendered as a page on this origin:
// an uploaded .html or .svg would otherwise run with access to the run.
const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const INLINE = /^(image\/(png|jpeg|gif|webp)|video\/)/;
function serveFile(res, file, { page = false, userFile = false } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'not found');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (page) headers['Content-Security-Policy'] = PAGE_CSP;
    if (userFile) {
      headers['Content-Security-Policy'] = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";
      if (!INLINE.test(type)) headers['Content-Disposition'] = 'attachment';
    }
    res.writeHead(200, headers);
    pipeline(fs.createReadStream(file), res).catch(() => res.destroy()); // an unreadable file must not take the server down
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

// Attachments removed on the page keep their files until the end; then media/ keeps only what the results point to.
function dropRemovedMedia(data) {
  const kept = new Set(Object.values(data.steps || {}).flatMap((s) => (Array.isArray(s?.media) ? s.media : [])));
  const dir = path.join(runDir, 'media');
  try {
    for (const name of fs.readdirSync(dir)) if (!kept.has('media/' + name)) fs.rmSync(path.join(dir, name), { force: true });
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('testdrive: could not tidy media/: ' + e.message); // the results are saved; leftovers are harmless
  }
}

async function handle(req, res) {
  // A foreign Host means DNS rebinding: another site resolving its name to 127.0.0.1 to read the run.
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) return send(res, 403, 'foreign host');
  let p;
  try {
    p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'bad path');
  }
  const media = p.startsWith('/media/') ? p.slice(7) : null;
  const prepared = p.startsWith('/files/') ? p.slice(7) : null; // prepared files and, in a recheck, last time's media; read-only
  if ((media ?? prepared) !== null && !SAFE_NAME.test(media ?? prepared)) return send(res, 400, 'bad name');

  if (req.method === 'GET') {
    if (p === '/') return serveFile(res, path.join(__dirname, 'page.html'), { page: true });
    if (p === '/run') return send(res, 200, JSON.stringify({ name: runName }), TYPES['.json']);
    if (p === '/steps.json') return serveFile(res, path.join(runDir, 'steps.json'));
    if (p === '/results.json') {
      const file = path.join(runDir, 'results.json');
      return fs.existsSync(file) ? serveFile(res, file) : send(res, 200, '{}', TYPES['.json']);
    }
    if (media) return serveFile(res, path.join(runDir, 'media', media), { userFile: true });
    if (prepared) return serveFile(res, path.join(runDir, 'files', prepared), { userFile: true });
    return send(res, 404, 'not found');
  }

  // Writes only from our own page: a foreign tab sends a different Origin, an old tab of another run a different run name.
  const origin = req.headers.origin;
  if (origin && !hosts.some((h) => origin === 'http://' + h)) return send(res, 403, 'foreign origin');
  if (req.headers['x-testdrive-run'] !== runName) return send(res, 409, 'another run');
  if (req.method !== 'PUT') return send(res, 404, 'not found');

  if (p === '/results.json') {
    if (finished) return send(res, 409, 'run finished'); // a save still in flight must not overwrite the finished results
    let data;
    try {
      data = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, 'bad json');
    }
    const file = path.join(runDir, 'results.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(file + '.tmp', file);
    if (data.finished === true) {
      finished = true;
      res.on('finish', () => {
        dropRemovedMedia(data);
        console.log('testdrive: finished ' + file);
        process.exit(0);
      });
    }
    return send(res, 204);
  }

  if (media) {
    const file = path.join(runDir, 'media', media);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      await pipeline(req, fs.createWriteStream(file));
    } catch {
      fs.rmSync(file, { force: true });
      return send(res, 500, 'upload failed');
    }
    return send(res, 204);
  }
  return send(res, 404, 'not found');
}

function launch(cmd, args) {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); // no browser opener: the URL is already printed
    child.unref();
  } catch {}
}

// Hyprland focuses a window that asks for activation when focus_on_activate is on; turn it off around the open.
function hyprFocusOnActivate(on) {
  if (on === undefined) {
    const r = spawnSync('hyprctl', ['-j', 'getoption', 'misc:focus_on_activate'], { encoding: 'utf8' });
    try {
      const j = JSON.parse(r.stdout);
      return j.bool ?? Boolean(j.int);
    } catch {
      return false;
    }
  }
  // Lua config (0.55+) takes eval; older hyprlang config takes keyword.
  const r = spawnSync('hyprctl', ['eval', `hl.config({ misc = { focus_on_activate = ${on} } })`], { encoding: 'utf8' });
  if ((r.stdout || '').trim() !== 'ok') spawnSync('hyprctl', ['keyword', 'misc:focus_on_activate', on ? '1' : '0']);
}

function openBrowser(url) {
  if (process.platform === 'darwin') return launch('open', ['-g', url]);
  if (process.platform === 'win32') return launch('cmd', ['/c', 'start', '', url]); // Windows has no reliable background open
  if (process.env.HYPRLAND_INSTANCE_SIGNATURE && hyprFocusOnActivate()) {
    hyprFocusOnActivate(false);
    let restored = false;
    const restore = () => restored || ((restored = true), hyprFocusOnActivate(true));
    process.on('exit', restore);
    setTimeout(restore, 1500).unref();
  }
  launch('xdg-open', [url]);
}

// Same run, same port: the page's localStorage is per origin, so resume should land on the same address.
function preferredPort(name) {
  let h = 5381;
  for (const ch of name) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return 4747 + (h % 100);
}

const server = http.createServer((req, res) =>
  handle(req, res).catch((e) => {
    console.error('testdrive: request failed: ' + (e && e.message)); // e.g. a full disk: the session should see why saves fail
    send(res, 500, String(e && e.message));
  }),
);

// One 'listening' handler for all attempts: a callback per attempt would print (and open) every port tried.
server.once('listening', () => {
  port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;
  console.log('testdrive: ' + url);
  if (!noOpen) openBrowser(url);
});

function listen(p, triesLeft) {
  server.removeAllListeners('error');
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && triesLeft > 1) return listen(p + 1, triesLeft - 1);
    fail('cannot listen: ' + e.message);
  });
  server.listen(p, '127.0.0.1');
}

listen(preferredPort(runName), 20);
