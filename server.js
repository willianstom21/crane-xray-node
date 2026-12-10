'use strict';

/*
 * crane-xray-node — supervisor + health-check front for Xray-core.
 *
 * Node listens on the public port (PORT env, default 8080) and:
 *   - answers ordinary HTTP requests with 200 (platform health checks
 *     on Lixev/Crane probe with plain HTTP; Xray's WebSocket entry
 *     alone does not return 200, which failed launch confirmation),
 *   - forwards WebSocket upgrades on /tk-rail to Xray on loopback.
 * It also:
 *   1. makes sure ./xray exists (downloads the pinned official release
 *      zip from GitHub and extracts the binary with a stdlib-only
 *      zip reader — no npm dependencies, no external unzip binary),
 *   2. renders config.json from config.json.template using the UUID
 *      environment variable (fails fast if UUID is unset),
 *   3. spawns ./xray run -config config.json, forwards its output,
 *      and restarts it with backoff if it exits.
 *
 * Xray itself listens on 127.0.0.1:18080 (VLESS + WebSocket, /tk-rail).
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const { spawn } = require('child_process');

const XRAY_VERSION = 'v26.11.9';
const XRAY_ZIP_URL =
  'https://github.com/XTLS/Xray-core/releases/download/' +
  XRAY_VERSION +
  '/Xray-linux-64.zip';

const BASE_DIR = __dirname;
const XRAY_BIN = path.join(BASE_DIR, 'xray');
const TEMPLATE_PATH = path.join(BASE_DIR, 'config.json.template');
const CONFIG_PATH = path.join(BASE_DIR, 'config.json');
const ZIP_PATH = path.join(BASE_DIR, 'xray-download.zip');

const PUBLIC_PORT = parseInt(process.env.PORT || '8080', 10);
const XRAY_PORT = 18080;
const WS_PATH = '/tk-rail';

function log(msg) {
  console.log('[supervisor] ' + msg);
}

function fail(msg) {
  console.error('[supervisor] FATAL: ' + msg);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* HTTP download with redirect following (stdlib only)                 */
/* ------------------------------------------------------------------ */

function download(url, dest, redirectsLeft) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft === undefined) redirectsLeft = 10;
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'crane-xray-node' } },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('too many redirects'));
            return;
          }
          resolve(download(res.headers.location, dest, redirectsLeft - 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
          return;
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.setTimeout(120000, () => {
      req.destroy(new Error('download timed out'));
    });
  });
}

/* ------------------------------------------------------------------ */
/* Minimal ZIP reader (stdlib only): finds one entry in the central    */
/* directory and extracts it. Supports stored (0) and deflate (8).     */
/* ------------------------------------------------------------------ */

function extractZipEntry(zipPath, entryName, destPath) {
  const buf = fs.readFileSync(zipPath);

  // Locate the End Of Central Directory record (scan from the end;
  // the EOCD is at least 22 bytes, comment up to 65535 bytes).
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no EOCD record)');

  const cdCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < cdCount; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error('corrupt central directory');
    }
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);

    if (name === entryName) {
      // Parse the local file header to find where the data starts.
      if (buf.readUInt32LE(localOff) !== 0x04034b50) {
        throw new Error('corrupt local header for ' + entryName);
      }
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);

      let data;
      if (method === 0) {
        data = Buffer.from(comp);
      } else if (method === 8) {
        data = zlib.inflateRawSync(comp);
      } else {
        throw new Error('unsupported zip compression method ' + method);
      }
      fs.writeFileSync(destPath, data);
      return data.length;
    }

    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('entry "' + entryName + '" not found in zip');
}

/* ------------------------------------------------------------------ */
/* Boot steps                                                          */
/* ------------------------------------------------------------------ */

async function ensureXray() {
  if (fs.existsSync(XRAY_BIN)) {
    log('xray binary already present, skipping download');
    return;
  }
  log('xray binary missing; downloading ' + XRAY_ZIP_URL);
  await download(XRAY_ZIP_URL, ZIP_PATH);
  const size = fs.statSync(ZIP_PATH).size;
  log('downloaded ' + size + ' bytes; extracting "xray" entry');
  const outSize = extractZipEntry(ZIP_PATH, 'xray', XRAY_BIN);
  fs.chmodSync(XRAY_BIN, 0o755);
  try {
    fs.unlinkSync(ZIP_PATH);
  } catch (_) {
    /* ignore */
  }
  log('xray extracted (' + outSize + ' bytes) and marked executable');
}

function renderConfig() {
  const uuid = process.env.UUID;
  if (!uuid) {
    fail(
      'UUID environment variable is not set. ' +
        'Set UUID to the VLESS client UUID in the Crane app settings.'
    );
  }
  if (
    !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      uuid
    )
  ) {
    fail('UUID environment variable does not look like a UUID');
  }
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  if (!template.includes('__UUID__')) {
    fail('config.json.template does not contain the __UUID__ placeholder');
  }
  let rendered = template.split('__UUID__').join(uuid);
  // Xray moves to loopback; the Node front owns the public port so
  // platform HTTP health checks get a 200. Template stays untouched
  // so the Docker/entrypoint path keeps working as before.
  rendered = rendered
    .split('"listen":"0.0.0.0"').join('"listen":"127.0.0.1"')
    .split('"port":8080').join('"port":' + XRAY_PORT);
  // Sanity: must be valid JSON before we hand it to Xray.
  JSON.parse(rendered);
  fs.writeFileSync(CONFIG_PATH, rendered);
  log('config.json rendered from template (UUID taken from environment)');
}

/* ------------------------------------------------------------------ */
/* Health-check front: 200 for plain HTTP, WS upgrade -> Xray         */
/* ------------------------------------------------------------------ */

function startFront() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
  });

  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath !== WS_PATH) {
      socket.destroy();
      return;
    }
    const upstream = net.connect(XRAY_PORT, '127.0.0.1', () => {
      let raw = req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n';
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        raw += req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1] + '\r\n';
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  server.on('error', (err) => {
    console.error('[supervisor] front server error: ' + err.message);
  });

  server.listen(PUBLIC_PORT, '0.0.0.0', () => {
    log('front listening on 0.0.0.0:' + PUBLIC_PORT +
        ' (health 200; WS ' + WS_PATH + ' -> 127.0.0.1:' + XRAY_PORT + ')');
  });
}

/* ------------------------------------------------------------------ */
/* Supervision loop                                                    */
/* ------------------------------------------------------------------ */

let child = null;
let stopping = false;
let restartDelayMs = 1000;
const MAX_RESTART_DELAY_MS = 30000;

function startXray() {
  log('starting: ./xray run -config config.json');
  child = spawn(XRAY_BIN, ['run', '-config', CONFIG_PATH], {
    cwd: BASE_DIR,
    stdio: 'inherit',
  });

  child.on('error', (err) => {
    console.error('[supervisor] failed to spawn xray: ' + err.message);
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;
    log(
      'xray exited (code=' + code + ', signal=' + signal + '); ' +
        'restarting in ' + restartDelayMs + 'ms'
    );
    setTimeout(() => {
      if (!stopping) startXray();
    }, restartDelayMs);
    restartDelayMs = Math.min(restartDelayMs * 2, MAX_RESTART_DELAY_MS);
  });

  // Reset backoff once the child has survived a while.
  setTimeout(() => {
    restartDelayMs = 1000;
  }, 60000);
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('received ' + signal + ', shutting down');
  if (child) {
    try {
      child.kill('SIGTERM');
    } catch (_) {
      /* ignore */
    }
    // Give xray a moment, then force-exit.
    setTimeout(() => process.exit(0), 3000).unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* ------------------------------------------------------------------ */

(async () => {
  try {
    await ensureXray();
  } catch (err) {
    fail('could not obtain xray binary: ' + err.message);
  }
  renderConfig();
  startFront();
  startXray();
  log('supervisor running; front on ' + PUBLIC_PORT +
      ', xray on 127.0.0.1:' + XRAY_PORT + ' (VLESS + WS, path /tk-rail)');
})();
