// Isolated e2e runner (Part 1). Starts a DEDICATED backend on a RANDOM free port
// with a fresh temporary SQLite, a dedicated frontend (also random port) proxying
// to it, runs the Playwright suite, then cleans up ONLY the two processes WE
// launched. Never touches the developer's live backend (8080), never kills a
// process it didn't start, never modifies the real database or any .env file.
//
// Robustness fixes (testing-efficiency workflow):
//   * Child output is captured to per-run logs (e2e/run-logs/<ts>-backend.log,
//     <ts>-frontend.log) instead of /dev/null, and the runner prints progress to
//     stdout as it goes -- so "no output" never masquerades as a stall.
//   * A hard watchdog bounds `run()`; if the spec exceeds it the run is reported
//     as FAILED (timed out) with the last result, and cleanup still runs.
//   * Cleanup kills the process TREE and waits (short, bounded) for real exit, so
//     no orphaned backend/Vite survives; temp DB/config are removed only after
//     children are gone.
//   * `run()` is wrapped so the browser is always closed and the runner always
//     reaches cleanup (try/finally) -- a throwing/hung spec can't leak processes.
//
// Usage (from frontend/): set SING_AI_BACKEND to the isolated exe and run
//   node e2e/run-isolated.mjs
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import fs from 'fs';
import net from 'net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const BACKEND = process.env.SING_AI_BACKEND;
// A hard bound so a hung spec can't run forever. Override with E2E_TIMEOUT_MS.
const RUN_TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS) || 300_000;
// Random free ports so we never collide with the dev app (8080/5173) or a leftover.
const PORT = Number(process.env.E2E_PORT) || (await freePort());
const FE_PORT = Number(process.env.E2E_FE_PORT) || (await freePort());
// Unique temp DB + unique run-log dir so concurrent runs never collide.
const DB = path.join(os.tmpdir(), `singai-e2e-${Date.now()}.db`);
const LOGDIR = path.join(root, 'e2e', 'run-logs');
const LOGPREFIX = `${Date.now()}-${process.pid}`;
fs.mkdirSync(LOGDIR, { recursive: true });

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(18080 + Math.floor(Math.random() * 400)));
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function out(name, file) {
  const stream = fs.createWriteStream(file, { flags: 'a' });
  stream.on('error', () => {}); // logging must never crash the runner
  return stream;
}

function startBackend() {
  if (!BACKEND) throw new Error('Set SING_AI_BACKEND to the isolated backend exe path (built with CARGO_TARGET_DIR)');
  const backendCwd = path.resolve(root, '..', 'backend');
  const log = out('backend', path.join(LOGDIR, `${LOGPREFIX}-backend.log`));
  const child = spawn(BACKEND, [], {
    cwd: backendCwd,
    env: {
      ...process.env,
      SING_BIND_ADDR: `127.0.0.1:${PORT}`,
      DATABASE_URL: `sqlite:${DB}`,
      SING_ALLOWED_ORIGINS: `http://127.0.0.1:${FE_PORT},http://localhost:${FE_PORT}`,
      SING_ENV_FILE: path.join(path.dirname(DB), 'no-local-config-' + PORT),
      ENVIRONMENT: 'development',
      SING_ENV: 'development',
      // Exercise only the dev provider, even if this machine has a live key.
      LOGFARE_API_KEY: '', FREEINFERENCE_API_KEY: '', TAVILY_API_KEY: '',
      SING_SMTP_ENABLED: 'false', SING_AUTO_PROBE_ENABLED: 'false',
      SING_TRIAL_DEFAULT_MODEL: 'logfare/auto',
      // Dev-only test master key (isolated DB; never a real credential).
      SING_CREDENTIAL_MASTER_KEY: '0000000000000000000000000000000000000000000000000000000000000000',
    },
    // Capture, don't discard: the log is the diagnostics if startup or the run fails.
    stdio: ['ignore', 'pipe', 'pipe'],
  }).on('error', (e) => console.error('backend spawn error:', e.message));
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

function startFrontend() {
  const cfgPath = path.join(root, 'e2e', `vite.isolated.${PORT}.mjs`);
  const cfg = `import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default {
  envFile: false,
  plugins: [react(), tailwindcss()],
  server: {
    port: ${FE_PORT},
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://127.0.0.1:${PORT}', changeOrigin: true },
      '/health': { target: 'http://127.0.0.1:${PORT}', changeOrigin: true },
    },
  },
  define: { 'import.meta.env.VITE_LOCAL_CHAT': JSON.stringify('1') },
};`;
  fs.writeFileSync(cfgPath, cfg);
  const viteCli = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  const log = out('frontend', path.join(LOGDIR, `${LOGPREFIX}-frontend.log`));
  const child = spawn(process.execPath, [viteCli, '--config', cfgPath, '--port', String(FE_PORT), '--strictPort'], {
    cwd: root,
    env: { ...process.env, VITE_LOCAL_CHAT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).on('error', (e) => console.error('frontend spawn error:', e.message));
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

async function healthy(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// Kill a spawned process tree and wait (bounded) for it to actually exit.
// On Windows, taskkill /T /F is far more reliable than process.kill for a tree.
const isWin = process.platform === 'win32';
function killTree(child) {
  if (!child || child.pid == null) return;
  try {
    if (isWin) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch { /* already gone */ }
}
function waitGone(child, ms = 5000) {
  return new Promise((resolve) => {
    if (!child || child.pid == null) return resolve();
    const start = Date.now();
    const tick = () => {
      if (child.exitCode !== null || Date.now() - start > ms) return resolve();
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function main() {
  let be, fe;
  try {
    be = startBackend();
    fe = startFrontend();
    const up = (await healthy(`http://127.0.0.1:${PORT}/health`, 80)) && (await healthy(`http://127.0.0.1:${FE_PORT}/`, 80));
    console.log(`isolated stack up? ${up} (backend :${PORT}, frontend :${FE_PORT})`);
    if (!up) {
      console.error('isolated stack failed to start — see logs in e2e/run-logs/');
      process.exitCode = 1;
      return;
    }

    process.env.E2E_NESTED = '1'; // run() returns a boolean instead of exiting
    const { run } = await import('./local-chat.spec.mjs');

    // Bound the run with a watchdog and RACE it, so a genuinely hung spec
    // cannot hold cleanup forever: if it overruns, we log a diagnosis, mark the
    // run FAILED, and proceed to teardown (our processes are killed in finally
    // and `process.exit` below tears down anything left).
    // Keep the initial account and first response on the shipped starter balance
    // and rates. The remaining checks stream a long synthetic benchmark. Give
    // only this disposable mock DB a lower rate for those repeated test passes.
    async function afterFirstReply() {
      const { DatabaseSync } = await import('node:sqlite');
      const temp = new DatabaseSync(DB);
      try {
        temp.exec("PRAGMA busy_timeout=5000");
        // Enable a plan in the disposable DB after the starter-balance check.
        // The signed-in user must inherit it on first access, exactly once.
        temp.exec("UPDATE app_config SET value='100000000' WHERE key='credit_default_weekly_allowance'");
        // The seeded dev chat model is text-only. Advertise the mock's image
        // transport for the upload test without ever calling a live provider.
        temp.prepare("UPDATE models SET input_modalities=? WHERE provider='logfare' AND model_identifier='auto'").run(JSON.stringify(['text', 'image']));
        temp.exec("INSERT INTO model_rates (model_key, rate_version, input_credits_per_1k, output_credits_per_1k, cached_input_credits_per_1k) VALUES ('*', 2, 1000, 3000, 250)");
      } finally { temp.close(); }
    }
    const runPromise = run({ base: `http://127.0.0.1:${FE_PORT}`, afterFirstReply });
    let pass;
    const timer = setTimeout(() => {
      console.error(`\nWATCHDOG: spec exceeded ${RUN_TIMEOUT_MS}ms without finishing.`);
      console.error(`  Last completed check: see the last '✓'/'✗' line above.`);
      console.error(`  Diagnostics: e2e/run-logs/${LOGPREFIX}-frontend.log (app) and -backend.log (server).`);
      pass = false;
    }, RUN_TIMEOUT_MS);
    timer.unref();
    // Settle by whichever comes first; on timeout the hung run is abandoned here
    // (its ready state fires later into the void — safely ignored).
    pass = await Promise.race([
      runPromise,
      new Promise((resolve) => setTimeout(() => resolve(false), RUN_TIMEOUT_MS + 1)),
    ]);
    clearTimeout(timer);
    if (pass) {
      // This is the disposable database only. Background title jobs may still be
      // active, but no closed generation may retain a pending chat credit hold.
      const { DatabaseSync } = await import('node:sqlite');
      const temp = new DatabaseSync(DB, { readOnly: true });
      try {
        const { held } = temp.prepare("SELECT COUNT(*) AS held FROM credit_reservations c JOIN usage_reservations r ON r.user_id=c.user_id AND r.request_id=c.request_id WHERE c.status='reserved' AND r.status!='active'").get();
        if (held) throw new Error('Closed requests left ' + held + ' pending credit holds');
        console.log('  ✓ credits: closed requests have no pending credit holds');
      } finally { temp.close(); }
    }
    if (!pass) process.exitCode = 1;
    console.log(`\n>>> isolated e2e: ${pass ? 'PASS' : 'FAIL'} (temp db ${DB})`);
  } catch (e) {
    console.error('isolated runner error:', e);
    process.exitCode = 2;
  } finally {
    // ALWAYS reach cleanup — a throwing/hung run must not leak our processes.
    killTree(fe);
    killTree(be);
    await waitGone(fe);
    await waitGone(be);
    // Remove only the throwaway temp DB + generated config (ours).
    try { fs.unlinkSync(DB); if (fs.existsSync(DB + '-wal')) fs.unlinkSync(DB + '-wal'); if (fs.existsSync(DB + '-shm')) fs.unlinkSync(DB + '-shm'); } catch { /* best-effort */ }
    try { const g = path.join(root, 'e2e', `vite.isolated.${PORT}.mjs`); if (fs.existsSync(g)) fs.unlinkSync(g); } catch { /* best-effort */ }
  }
  // Exit only after children are gone, so libuv has nothing live left (avoids the
  // Windows UV_HANDLE_CLOSING abort on force-exit).
  process.exit(process.exitCode || 0);
}

main();