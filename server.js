// JavaScript | server.js | Node.js 20+ (Linux/Codespaces) | Google Meet Audio Bot API + Playwright + FFmpeg
'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const RECORDINGS_DIR = path.resolve(__dirname, 'recordings');
const PROFILE_DIR = path.resolve(__dirname, 'chrome-profile');

fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
fs.mkdirSync(PROFILE_DIR, { recursive: true });

const app = express();
app.use(cors());
app.use(express.json());

const state = {
  status: 'idle', // idle | joining | waiting_admission | recording | stopping | error
  roomUrl: null,
  recordingFile: null,
  startedAtMs: null,
  bytesWritten: 0,
  lastError: null,
  browserContext: null,
  page: null,
  ffmpegProc: null,
};

function requireAuth(req, res, next) {
  if (!BOT_TOKEN) return next();
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token !== BOT_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

function sanitizeRecordingName(name) {
  const base = path.basename(String(name || ''));
  if (!/^[A-Za-z0-9._-]+\.webm$/.test(base)) {
    return null;
  }
  return base;
}

function getRecordingBytes(filename) {
  if (!filename) return 0;
  try {
    const stat = fs.statSync(path.join(RECORDINGS_DIR, filename));
    return stat.size;
  } catch {
    return state.bytesWritten || 0;
  }
}

async function ensureBrowser() {
  if (state.browserContext) {
    return state.browserContext;
  }

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 720 },
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  context.on('close', () => {
    state.browserContext = null;
    state.page = null;
  });

  state.browserContext = context;
  const pages = context.pages();
  state.page = pages.length > 0 ? pages[0] : await context.newPage();
  return context;
}

async function openLoginPageOnBoot() {
  try {
    await ensureBrowser();
    if (state.page && state.page.url() === 'about:blank') {
      await state.page.goto('https://accounts.google.com', {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      }).catch(() => {});
    }
  } catch (err) {
    state.lastError = `Browser launch failed: ${err.message}`;
    console.error(state.lastError);
  }
}

async function muteMicAndCamera(page) {
  const toggleSelectors = [
    'button[aria-label*="Turn off microphone" i]',
    'div[role="button"][aria-label*="Turn off microphone" i]',
    'button[aria-label*="Turn off camera" i]',
    'div[role="button"][aria-label*="Turn off camera" i]',
  ];

  for (const selector of toggleSelectors) {
    try {
      const btn = page.locator(selector).first();
      if (await btn.isVisible({ timeout: 1500 })) {
        await btn.click({ timeout: 2000 }).catch(() => {});
      }
    } catch {
      // Ignore if already muted/off or absent
    }
  }
}

async function clickJoinButton(page) {
  const joinSelectors = [
    'button:has-text("Join now")',
    'button:has-text("Ask to join")',
    'button:has-text("Switch here")',
    'span:has-text("Join now")',
    'span:has-text("Ask to join")',
  ];

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await muteMicAndCamera(page);
    for (const selector of joinSelectors) {
      try {
        const loc = page.locator(selector).first();
        if (await loc.isVisible({ timeout: 500 })) {
          await loc.click({ timeout: 3000 });
          return selector.includes('Ask to join') ? 'asked' : 'joined';
        }
      } catch {
        // Keep polling until pre-join screen settles
      }
    }
    await page.waitForTimeout(1000);
  }
  throw new Error('Join button not found (check Google login via noVNC :6080)');
}

function startFfmpeg(filename) {
  const outPath = path.join(RECORDINGS_DIR, filename);
  const proc = spawn(
    'ffmpeg',
    [
      '-y',
      '-f', 'pulse',
      '-i', 'meet_sink.monitor',
      '-ac', '1',
      '-ar', '16000',
      '-c:a', 'libopus',
      '-b:a', '16k',
      '-f', 'webm',
      outPath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  proc.stderr.on('data', (chunk) => {
    const line = chunk.toString();
    if (line.toLowerCase().includes('error')) {
      console.error('[ffmpeg]', line.trim());
    }
  });

  proc.on('exit', (code, signal) => {
    if (state.ffmpegProc === proc) {
      state.ffmpegProc = null;
      if (state.status === 'recording') {
        state.status = 'idle';
        state.lastError = code !== 0 && signal !== 'SIGINT'
          ? `ffmpeg exited unexpectedly (code=${code}, signal=${signal})`
          : null;
      }
    }
  });

  state.ffmpegProc = proc;
}

async function stopFfmpegGracefully() {
  const proc = state.ffmpegProc;
  if (!proc) return;

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    proc.once('exit', finish);
    proc.kill('SIGINT');

    setTimeout(() => {
      if (!settled) {
        proc.kill('SIGKILL');
        finish();
      }
    }, 5000);
  });

  state.ffmpegProc = null;
}

async function leaveMeetCall() {
  if (!state.page) return;
  try {
    const leaveBtn = state.page.locator('button[aria-label*="Leave call" i]').first();
    if (await leaveBtn.isVisible({ timeout: 2000 })) {
      await leaveBtn.click({ timeout: 2000 }).catch(() => {});
    }
    await state.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
  } catch {
    // Ignore page navigation errors on teardown
  }
}

app.get('/status', (_req, res) => {
  const elapsedSec =
    state.startedAtMs && state.status === 'recording'
      ? Math.floor((Date.now() - state.startedAtMs) / 1000)
      : 0;
  const bytesWritten =
    state.status === 'recording' && state.recordingFile
      ? getRecordingBytes(state.recordingFile)
      : state.bytesWritten;

  res.json({
    status: state.status,
    roomUrl: state.roomUrl,
    recordingFile: state.recordingFile,
    elapsedSec,
    bytesWritten,
    lastError: state.lastError,
  });
});

app.post('/join', requireAuth, async (req, res) => {
  const roomUrl = String(req.body?.roomUrl || '').trim();
  if (!roomUrl || !/^https:\/\/meet\.google\.com\/[a-z0-9-]+/i.test(roomUrl)) {
    return res.status(400).json({ error: 'Valid Google Meet roomUrl is required' });
  }
  if (state.status === 'joining' || state.status === 'recording') {
    return res.status(409).json({ error: `Bot is already ${state.status}` });
  }

  state.status = 'joining';
  state.roomUrl = roomUrl;
  state.lastError = null;
  state.bytesWritten = 0;

  try {
    await ensureBrowser();
    if (!state.page || state.page.isClosed()) {
      state.page = await state.browserContext.newPage();
    }

    await state.page.goto(roomUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await state.page.waitForTimeout(2500);

    const joinResult = await clickJoinButton(state.page);
    if (joinResult === 'asked') {
      state.status = 'waiting_admission';
    }

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `Meet_${ts}.webm`;
    state.recordingFile = filename;
    state.startedAtMs = Date.now();

    startFfmpeg(filename);
    state.status = 'recording';

    return res.json({
      ok: true,
      status: state.status,
      joinResult,
      recordingFile: filename,
    });
  } catch (err) {
    state.status = 'error';
    state.lastError = err.message;
    await stopFfmpegGracefully();
    return res.status(500).json({ error: err.message });
  }
});

app.post('/stop', requireAuth, async (_req, res) => {
  if (state.status !== 'recording' && state.status !== 'joining' && state.status !== 'waiting_admission') {
    return res.status(409).json({ error: `Bot is not active (status=${state.status})` });
  }

  state.status = 'stopping';
  const file = state.recordingFile;

  await stopFfmpegGracefully();
  state.bytesWritten = getRecordingBytes(file);
  await leaveMeetCall();

  state.status = 'idle';
  state.roomUrl = null;
  state.startedAtMs = null;

  return res.json({ ok: true, file });
});

app.get('/recordings', (_req, res) => {
  try {
    const entries = fs.readdirSync(RECORDINGS_DIR, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && e.name.endsWith('.webm'))
      .map((e) => {
        const stat = fs.statSync(path.join(RECORDINGS_DIR, e.name));
        return {
          name: e.name,
          sizeBytes: stat.size,
          createdAtMs: Math.floor(stat.birthtimeMs || stat.mtimeMs),
        };
      })
      .sort((a, b) => b.createdAtMs - a.createdAtMs);

    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/recordings/:name', (req, res) => {
  const safeName = sanitizeRecordingName(req.params.name);
  if (!safeName) {
    return res.status(400).json({ error: 'Invalid recording filename' });
  }
  const fullPath = path.join(RECORDINGS_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Recording not found' });
  }
  return res.download(fullPath, safeName);
});

app.delete('/recordings/:name', requireAuth, (req, res) => {
  const safeName = sanitizeRecordingName(req.params.name);
  if (!safeName) {
    return res.status(400).json({ error: 'Invalid recording filename' });
  }
  if (state.status === 'recording' && state.recordingFile === safeName) {
    return res.status(409).json({ error: 'Cannot delete active recording' });
  }
  const fullPath = path.join(RECORDINGS_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Recording not found' });
  }
  fs.unlinkSync(fullPath);
  return res.json({ ok: true, deleted: safeName });
});

app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Meet Audio Bot</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 760px; margin: 32px auto; padding: 0 16px; background: #0f1115; color: #e6e8ec; }
    h1 { font-size: 1.4rem; margin-bottom: 16px; }
    .card { background: #171a21; border: 1px solid #262b36; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    label { display: block; font-size: 0.85rem; color: #9aa3b2; margin-bottom: 6px; }
    input { width: 100%; box-sizing: border-box; padding: 10px; border-radius: 8px; border: 1px solid #2e3442; background: #0f1115; color: #e6e8ec; margin-bottom: 12px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; }
    button { padding: 10px 16px; border-radius: 8px; border: 0; cursor: pointer; font-weight: 600; }
    button.primary { background: #3b82f6; color: #fff; }
    button.danger { background: #ef4444; color: #fff; }
    button.ghost { background: #262b36; color: #e6e8ec; }
    pre { background: #0f1115; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
    .rec { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid #262b36; gap: 10px; }
    .rec:last-child { border-bottom: 0; }
    a { color: #60a5fa; text-decoration: none; }
  </style>
</head>
<body>
  <h1>Meet Audio Bot</h1>
  <div class="card">
    <label for="token">BOT_TOKEN (optional)</label>
    <input id="token" type="password" placeholder="Leave empty if BOT_TOKEN is not set" />
    <label for="roomUrl">Google Meet URL</label>
    <input id="roomUrl" type="url" placeholder="https://meet.google.com/abc-defg-hij" />
    <div class="row">
      <button class="primary" onclick="joinMeet()">Join &amp; Record</button>
      <button class="danger" onclick="stopMeet()">Stop &amp; Leave</button>
      <button class="ghost" onclick="refreshAll()">Refresh</button>
    </div>
  </div>
  <div class="card">
    <label>Status</label>
    <pre id="statusBox">Loading...</pre>
  </div>
  <div class="card">
    <label>Recordings</label>
    <div id="recordingsBox">Loading...</div>
  </div>
  <script>
    const tokenInput = document.getElementById('token');
    tokenInput.value = localStorage.getItem('bot_token') || '';
    tokenInput.addEventListener('change', () => localStorage.setItem('bot_token', tokenInput.value.trim()));

    function authHeaders() {
      const t = tokenInput.value.trim();
      return t ? { 'Authorization': 'Bearer ' + t } : {};
    }

    async function joinMeet() {
      const roomUrl = document.getElementById('roomUrl').value.trim();
      const res = await fetch('/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ roomUrl })
      });
      const data = await res.json();
      if (!res.ok) alert(data.error || 'Join failed');
      refreshAll();
    }

    async function stopMeet() {
      const res = await fetch('/stop', { method: 'POST', headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) alert(data.error || 'Stop failed');
      refreshAll();
    }

    async function delRec(name) {
      const res = await fetch('/recordings/' + encodeURIComponent(name), {
        method: 'DELETE',
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok) alert(data.error || 'Delete failed');
      refreshAll();
    }

    async function refreshAll() {
      try {
        const [sRes, rRes] = await Promise.all([fetch('/status'), fetch('/recordings')]);
        const sData = await sRes.json();
        const rData = await rRes.json();
        document.getElementById('statusBox').textContent = JSON.stringify(sData, null, 2);
        const box = document.getElementById('recordingsBox');
        if (!Array.isArray(rData) || rData.length === 0) {
          box.textContent = 'No recordings yet.';
          return;
        }
        box.innerHTML = rData.map(r => \`
          <div class="rec">
            <div>
              <a href="/recordings/\${encodeURIComponent(r.name)}">\${r.name}</a>
              <span style="color:#9aa3b2;font-size:0.8rem"> (\${(r.sizeBytes / 1024).toFixed(1)} KB)</span>
            </div>
            <button class="ghost" onclick="delRec('\${r.name}')">Delete</button>
          </div>\`).join('');
      } catch (e) {
        document.getElementById('statusBox').textContent = 'Error: ' + e.message;
      }
    }

    refreshAll();
    setInterval(refreshAll, 3000);
  </script>
</body>
</html>`);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Meet Audio Bot API listening on http://0.0.0.0:${PORT}`);
  openLoginPageOnBoot();
});
