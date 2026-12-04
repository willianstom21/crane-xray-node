'use strict';

/*
 * crane-xray-node — supervisor for Xray-core on Crane Cloud MIRA.
 *
 * Node itself does NOT listen on any port. It only:
 *   1. makes sure ./xray exists (downloads the pinned official release
 *      zip from GitHub and extracts the binary with a stdlib-only
 *      zip reader — no npm dependencies, no external unzip binary),
 *   2. renders config.json from config.json.template using the UUID
 *      environment variable (fails fast if UUID is unset),
 *   3. spawns ./xray run -config config.json, forwards its output,
 *      and restarts it with backoff if it exits.
 *
 * Xray owns port 8080 (VLESS + WebSocket, path /tk-rail).
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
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
  const rendered = template.split('__UUID__').join(uuid);
  // Sanity: must be valid JSON before we hand it to Xray.
  JSON.parse(rendered);
  fs.writeFileSync(CONFIG_PATH, rendered);
  log('config.json rendered from template (UUID taken from environment)');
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
  startXray();
  log('supervisor running; xray owns port 8080 (VLESS + WS, path /tk-rail)');
})();
