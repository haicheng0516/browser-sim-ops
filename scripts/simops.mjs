#!/usr/bin/env node
// simops: run confirmed iOS Simulator steps through one reused serve-sim
// connection (native HID + accessibility snapshot), with lease, pause and
// fail-stop rules. Requires Node >= 22 (global WebSocket/fetch) and macOS Xcode.
//
//   simops.mjs doctor  [--udid U]
//   simops.mjs start   --udid U --owner NAME
//   simops.mjs hold    --udid U --owner NAME --note N [--work W] [--holder-pid PID]
//   simops.mjs release --udid U --owner NAME --note N [--work W]   (also stops the helper this owner started)
//   simops.mjs guard   --udid U --owner NAME [--require-lease yes]   (holds the device lock until stdin EOF; see cmdGuard)
//   simops.mjs ax      --udid U [--limit N]
//   simops.mjs check   --plan FILE|- [--udid U]        (offline plan format check; no device, lease or lock)
//   simops.mjs run     --udid U --owner NAME --plan FILE|- [--screenshot OUT.png] [--pause-file F]
//   simops.mjs pause|resume --udid U
//   simops.mjs stop    --udid U --owner NAME
//   simops.mjs unlock  --udid U --owner NAME   (only a lock whose holder process has exited)
//
// Exit codes: 0 ok, 1 failed, 2 usage/plan error, 3 unknown result (verify, do
// not resend), 4 device busy/lease mismatch (busy adds state SIM_BUSY + a stderr line), 5 paused.
//
// hold/start/run reclaim conflicting leases only when provably abandoned
// (see reclaimReasons); SIMOPS_RECLAIM_IDLE_MIN sets the idle window (default 30).
// start/run/stop/guard also check FY_SIM_OWNER, FY_SIM_NOTE, FY_SIM_WORK and FY_TASK_CONTEXT
// against the lease when the caller was dispatched with them (see checkTask).
// hold without --holder-pid is judged by that idle window alone; hold again with
// the same owner/note/work to restart it during a longer job.

import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPlan, validatePlan, flattenAx, summarize, StepError } from './lib/engine.mjs';

import { appAxOn, withAppAx } from './lib/appax.mjs';
import { withDeviceLock, stopOwnedHelper, unlockStale, reclaimCheck, pendingHelperGone } from './lib/lifecycle.mjs';

const EXIT = { ok: 0, failed: 1, usage: 2, unknown: 3, busy: 4, paused: 5 };

// ---------- args / output ----------

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return { _: 'help', topic: rest[0] };
  if (rest.includes('--help') || rest.includes('-h')) return { _: 'help', topic: cmd };
  const o = { _: cmd };
  const options = ['udid', 'owner', 'plan', 'screenshot', 'pause-file', 'limit'];
  if (cmd === 'hold' || cmd === 'release') options.push('note', 'work');
  if (cmd === 'hold') options.push('holder-pid');
  if (cmd === 'guard') options.push('require-lease');
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!k.startsWith('--')) throw usage(`unexpected argument ${k}`);
    const key = k.slice(2);
    if (!options.includes(key) || Object.hasOwn(o, key)) throw usage(`unknown or duplicate option ${k}`);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) throw usage(`${k} requires a value`);
    else { o[key] = next; i++; }
  }
  return o;
}
function usage(msg) { return Object.assign(new Error(msg), { exit: EXIT.usage }); }
function out(obj) { process.stdout.write(JSON.stringify(obj, null, ['hold', 'release', 'guard'].includes(process.argv[2]) ? 0 : 2) + '\n'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const need = (o, ...keys) => keys.forEach(k => { if (!o[k] || o[k] === true) throw usage(`--${k} is required`); });

function normalizeUdid(value) {
  if (typeof value !== 'string' || !/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(value))
    throw usage('--udid must be a simulator UDID (8-4-4-4-12 hex)');
  return value.toUpperCase();
}

// ---------- AX reads ----------

const validAx = raw => { try { flattenAx(raw); return true; } catch { return false; } };
/** One /ax read that turns app accessibility on the first time the screen is unreadable (S1-49). */
const axReader = (udid, read) => withAppAx(read, validAx, () => appAxOn(udid, stateDir()));
const fetchAx = h => async () => {
  const r = await fetch(`${h.http}/ax`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

// ---------- local state (outside any repo) ----------

function stateDir() {
  const base = process.env.SIMOPS_STATE_DIR ||
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'browser-sim-ops');
  fs.mkdirSync(path.join(base, 'leases'), { recursive: true, mode: 0o700 });
  return base;
}
const leaseFile = udid => path.join(stateDir(), 'leases', `${udid}.json`);
const pauseFile = udid => path.join(stateDir(), `pause-${udid}`);
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function alive(pid) { if (!Number.isInteger(pid) || pid <= 1) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
// ps output (notably lstart) depends on locale and time zone; pin both so two
// processes in different environments compare the same instance equally.
const PS_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC0' };
const START_CLOCK = 'ps-lstart/C/UTC0';
// ps is setuid root, and macOS refuses to exec setuid programs inside a sandbox. Read the same two fields
// through libproc/sysctl there, printed exactly as ps prints them, so a start time recorded inside a sandbox
// equals one recorded outside. Only the argv part of procargs is output (the buffer also holds the environment).
const PROC_PY = `
import ctypes, struct, sys, time
field, pid = sys.argv[1], int(sys.argv[2])
if field == 'lstart':
    buf = ctypes.create_string_buffer(136)
    lib = ctypes.CDLL('/usr/lib/libproc.dylib')
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136) != 136: sys.exit(1)
    print(time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(struct.unpack_from('=Q', buf, 120)[0])))
elif field == 'args':
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    mib = (ctypes.c_int * 3)(1, 49, pid)
    if ctypes.CDLL(None).sysctl(mib, 3, buf, ctypes.byref(size), None, ctypes.c_size_t(0)) != 0: sys.exit(1)
    raw = buf.raw[:size.value]
    argc = struct.unpack_from('=i', raw)[0]
    rest = raw[4:]
    rest = rest[rest.index(b'\\0'):].lstrip(b'\\0')
    argv = rest.split(b'\\0')[:argc]
    if argc < 1 or len(argv) < argc: sys.exit(1)
    sys.stdout.buffer.write(b' '.join(argv))
else: sys.exit(1)
`;
function psField(pid, field) {
  const run = (cmd, args, timeout) => String(execFileSync(cmd, args, { encoding: 'utf8', timeout, env: PS_ENV, stdio: ['ignore', 'pipe', 'ignore'] })).trim() || null;
  try { return run('ps', ['-p', String(pid), '-o', `${field}=`], 2000); }
  catch (e) {
    // Only when ps itself could not be started; a ps that ran and found nothing is the answer.
    if (e.code !== 'EPERM' || process.platform !== 'darwin') return null;
    try { return run('/usr/bin/python3', ['-I', '-c', PROC_PY, field, String(pid)], 5000); } catch { return null; }
  }
}
/** Only the executable or a supported interpreter's immediate script counts.
 * ps does not provide structured argv: flags/quoting in that position are not guessed. */
function processIdentity(pid, udid, custom = process.env.SIMOPS_SERVE_SIM) {
  if (!alive(pid)) return 'gone';
  const args = psField(pid, 'args');
  if (!args) return alive(pid) ? 'unknown' : 'gone';
  const argv = args.split(/\s+/);
  const interpreter = /^(?:node(?:js)?|python(?:\d+(?:\.\d+)*)?|sh|bash|zsh)$/.test(path.basename(argv[0]));
  const command = argv[interpreter ? 1 : 0];
  if (!command || command.startsWith('-') || /["'\\]/.test(command)) return 'unknown';
  if (custom && udid && command === path.resolve(custom) && argv.some(arg => arg.toUpperCase() === udid)) return 'serve-sim';
  if (/^(?:\/(?:\S*\/)?)?serve-sim(?:\.js)?$/.test(command)) return 'serve-sim';
  if (orcaApps().some(app => runsOrcaCopy(args, app))) return 'serve-sim';
  return 'other';
}
/** Orca's bundled copy, matched by its full path (which may contain spaces): run by node, or by Orca's own
 * executable acting as node. Any other program that merely names the path as data does not count. */
function runsOrcaCopy(args, app) {
  const script = orcaServeSim(app);
  const at = args.indexOf(` ${script}`);
  if (at < 1 || !['', ' '].includes(args.charAt(at + 1 + script.length))) return false;
  const exe = args.slice(0, at);
  return /^(?:\/(?:[^\s"'\\]*\/)?)?node(?:js)?$/.test(exe)
    || (exe.startsWith(`${app}/Contents/`) && /^(?:MacOS|Frameworks\/Orca Helper[^/]*\.app\/Contents\/MacOS)\/Orca[^/-]*$/.test(exe.slice(app.length + 10)));
}
/** Process start time; with the PID it identifies one process instance. */
const processStart = pid => (alive(pid) ? psField(pid, 'lstart') : null);

// ---------- interruption ----------
// SIGINT/SIGTERM while a device lock is held must never kill the process
// outright: the flag is honoured at the next pause check and finally blocks
// release the lock. Before the lock is taken the default behaviour is kept.
const interrupt = { hit: false, waiters: new Set() };
let activeTransport = null; // for a best-effort touch release on a hard exit
function trapSignals(onSecond) {
  // A second signal means "exit now": release only our own lock and leave
  // every other record (lease, start_pending) for inspection.
  const on = () => {
    if (interrupt.hit) { try { activeTransport?.releaseTouch(); } catch {} onSecond(); return; }
    interrupt.hit = true; for (const f of interrupt.waiters) f();
  };
  process.on('SIGINT', on); process.on('SIGTERM', on);
  return () => { process.off('SIGINT', on); process.off('SIGTERM', on); };
}

// ---------- serve-sim discovery (reuse what is installed; never auto-download) ----------

// Orca ships its own serve-sim. It is run in place, read only: never copied, changed or linked.
// Only versions this tool has been used with are taken; a later 0.x may change the protocol.
const ORCA_MIN = [0, 1, 47], ORCA_BELOW = [0, 2, 0];
const SERVE_SIM_INSTALL = 'npm install --global serve-sim@0.1.48';
function orcaApps() {
  if (process.env.SIMOPS_ORCA_APP) return [path.resolve(process.env.SIMOPS_ORCA_APP)];
  return ['/Applications/Orca.app', path.join(os.homedir(), 'Applications', 'Orca.app')];
}
function orcaServeSim(app) { return path.join(app, 'Contents', 'Resources', 'node_modules', 'serve-sim', 'dist', 'serve-sim.js'); }
/** { source } when a suitable copy exists; otherwise { why } for each copy that was found but not used. */
function orcaCopy() {
  const why = [];
  for (const app of orcaApps()) {
    const script = orcaServeSim(app);
    if (!fs.existsSync(script)) continue;
    const version = String(readJson(path.join(path.dirname(script), '..', 'package.json'))?.version ?? '');
    const v = /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null;
    if (v && cmpVer(v, ORCA_MIN) >= 0 && cmpVer(v, ORCA_BELOW) < 0) return { source: { cmd: process.execPath, pre: [script], from: `orca@${version}` }, why };
    why.push(`${script} is ${version || 'of unknown version'}, needs >=${ORCA_MIN.join('.')} <${ORCA_BELOW.join('.')}`);
  }
  return { source: null, why };
}
function missingServeSim() {
  const { why } = orcaCopy();
  return `serve-sim not found (looked at SIMOPS_SERVE_SIM, PATH, the npx cache and Orca.app)${why.length ? `; not used: ${why.join('; ')}` : ''}. Install it once: ${SERVE_SIM_INSTALL} (this tool never downloads it)`;
}

function findServeSim() {
  const env = process.env.SIMOPS_SERVE_SIM ? path.resolve(process.env.SIMOPS_SERVE_SIM) : null;
  if (env) return env.endsWith('.js') ? { cmd: process.execPath, pre: [env], from: 'SIMOPS_SERVE_SIM' } : { cmd: env, pre: [], from: 'SIMOPS_SERVE_SIM' };
  const which = spawnSync('/usr/bin/which', ['serve-sim'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return { cmd: which.stdout.trim(), pre: [], from: 'PATH' };
  // npx cache: pick the highest installed version
  const npx = path.join(os.homedir(), '.npm', '_npx');
  let best = null;
  try {
    for (const d of fs.readdirSync(npx)) {
      const pkg = readJson(path.join(npx, d, 'node_modules', 'serve-sim', 'package.json'));
      if (!pkg) continue;
      const v = pkg.version.split('.').map(Number);
      if (!best || cmpVer(v, best.v) > 0)
        best = { v, cmd: process.execPath, pre: [path.join(npx, d, 'node_modules', 'serve-sim', 'dist', 'serve-sim.js')], from: `npx-cache@${pkg.version}` };
    }
  } catch { /* no cache */ }
  return best ?? orcaCopy().source;
}
function cmpVer(a, b) { for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; }
function serveSim(args, opts = {}) {
  const s = opts.source ?? findServeSim();
  if (!s) throw Object.assign(new Error(missingServeSim()), { exit: EXIT.failed });
  return spawnSync(s.cmd, [...s.pre, ...args], { encoding: 'utf8', timeout: opts.timeout ?? 60000, cwd: os.tmpdir() });
}

const helperState = udid => readJson(path.join(os.tmpdir(), 'serve-sim', `server-${udid}.json`));

/** Running serve-sim endpoint for this exact UDID, or null. */
async function helperFor(udid, command = readJson(leaseFile(udid))?.helper_command ?? process.env.SIMOPS_SERVE_SIM) {
  const st = helperState(udid);
  if (!st || st.device !== udid || !alive(st.pid)) return null;
  // A leftover state file whose PID now belongs to another program is stale.
  if (['gone', 'other'].includes(processIdentity(st.pid, udid, command))) return null;
  const endpoint = new URL(st.wsUrl);
  if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password)
    throw new Error('helper endpoint must be a local unauthenticated ws URL');
  const http = st.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
  try {
    const r = await fetch(`${http}/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (e) {
    if (interrupt.hit) throw Object.assign(new StepError('paused', 'paused while probing serve-sim health'), { exit: EXIT.paused });
    throw new Error(`helper pid ${st.pid} is alive but unhealthy (${e.message}); will not restart or release it automatically`);
  }
  return { ...st, http };
}

function bootedDevices() {
  const j = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8', timeout: 10000 }));
  return Object.entries(j.devices).flatMap(([rt, ds]) => ds.map(d => ({ udid: d.udid, name: d.name, runtime: rt.split('.').pop(), state: d.state })));
}

// ---------- transport over one WebSocket ----------

const HID = (() => {
  const m = {};
  'abcdefghijklmnopqrstuvwxyz'.split('').forEach((c, i) => { m[c] = { u: 4 + i }; m[c.toUpperCase()] = { u: 4 + i, s: true }; });
  '1234567890'.split('').forEach((c, i) => { m[c] = { u: 30 + i }; });
  '!@#$%^&*()'.split('').forEach((c, i) => { m[c] = { u: 30 + i, s: true }; });
  const pairs = [['\n', 40], [' ', 44], ['-', 45], ['=', 46], ['[', 47], [']', 48], ['\\', 49], [';', 51], ["'", 52], ['`', 53], [',', 54], ['.', 55], ['/', 56], ['\t', 43]];
  const shifted = [['_', 45], ['+', 46], ['{', 47], ['}', 48], ['|', 49], [':', 51], ['"', 52], ['~', 53], ['<', 54], ['>', 55], ['?', 56]];
  pairs.forEach(([c, u]) => { m[c] = { u }; });
  shifted.forEach(([c, u]) => { m[c] = { u, s: true }; });
  return m;
})();
const KEYS = { enter: 40, return: 40, escape: 41, backspace: 42, delete: 42, tab: 43, space: 44 };

async function openTransport(h, pausePath) {
  let ws, timer, rejectConnect;
  let closed = false;
  const onSig = () => {
    rejectConnect?.(Object.assign(new StepError('paused', 'paused while connecting to serve-sim'), { exit: EXIT.paused }));
  };
  const close = () => {
    interrupt.waiters.delete(onSig);
    if (ws) {
      ws.onopen = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch {}
    }
  };
  // Interruption must unwind the enclosing command lock even before the
  // socket opens. A hard process kill still leaves the conservative lock.
  interrupt.waiters.add(onSig);
  try {
    if (interrupt.hit) throw Object.assign(new StepError('paused', 'paused before connecting to serve-sim'), { exit: EXIT.paused });
    ws = new WebSocket(h.wsUrl);
    ws.binaryType = 'arraybuffer';
    await new Promise((res, rej) => {
      rejectConnect = rej;
      timer = setTimeout(() => rej(new Error('websocket connect timeout')), 5000);
      ws.onopen = res;
      ws.onerror = () => rej(new Error(`websocket connect failed: ${h.wsUrl}`));
      ws.onclose = () => {
        closed = true;
        rejectConnect?.(new Error('websocket closed while connecting'));
      };
    });
  } catch (e) {
    close();
    throw e;
  } finally {
    clearTimeout(timer);
    rejectConnect = null;
    interrupt.waiters.delete(onSig);
    if (ws) ws.onopen = ws.onerror = null;
  }
  let down = null; // a touch that has begun but not ended
  const paused = () => interrupt.hit || fs.existsSync(pausePath) || (process.env.SIMOPS_PAUSE_FILE ? fs.existsSync(process.env.SIMOPS_PAUSE_FILE) : false);
  const partial = (what, done, total) => new StepError('paused', `paused during ${what}: ${done} of ${total} sent; the input is partial and cannot be undone`, { partial: true });
  const send = (type, obj) => {
    if (closed || ws.readyState !== WebSocket.OPEN) throw new StepError('connection_lost', 'serve-sim connection closed');
    const b = new TextEncoder().encode(JSON.stringify(obj));
    const msg = new Uint8Array(1 + b.length); msg[0] = type; msg.set(b, 1);
    ws.send(msg);
  };
  const getJson = async p => {
    const r = await fetch(`${h.http}${p}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new StepError('tool_error', `${p} HTTP ${r.status}`);
    return r.json();
  };
  const key = async (u, shift) => {
    if (shift) send(6, { type: 'down', usage: 225 });
    send(6, { type: 'down', usage: u }); send(6, { type: 'up', usage: u });
    if (shift) send(6, { type: 'up', usage: 225 });
    await sleep(4);
  };
  return {
    readAx: () => getJson('/ax'),
    foreground: async () => { try { return (await getJson('/foreground')).bundleId ?? null; } catch { return null; } },
    tap: async (x, y) => { down = { x, y }; send(3, { type: 'begin', x, y }); await sleep(40); send(3, { type: 'end', x, y }); down = null; await sleep(10); },
    releaseTouch: () => { if (down) { const d = down; down = null; send(3, { type: 'end', x: d.x, y: d.y }); } },
    swipe: async (from, to, ms) => {
      const n = Math.max(4, Math.round(ms / 16));
      let x = from[0], y = from[1];
      down = { x, y };
      send(3, { type: 'begin', x, y });
      for (let i = 1; i <= n; i++) {
        if (paused()) { send(3, { type: 'end', x, y }); down = null; throw partial('swipe', i - 1, n); } // lift the finger first
        await sleep(ms / n);
        x = from[0] + (to[0] - from[0]) * i / n; y = from[1] + (to[1] - from[1]) * i / n;
        down = { x, y };
        send(3, { type: 'move', x, y });
      }
      send(3, { type: 'end', x: to[0], y: to[1] }); down = null; await sleep(10);
    },
    typeText: async text => {
      const chars = [...text];
      for (const c of chars) if (!HID[c]) throw new StepError('unsupported_text', `character ${JSON.stringify(c)} not on US keyboard; use the platform text tool instead`);
      for (let i = 0; i < chars.length; i++) {
        if (i > 0 && i % 16 === 0 && paused()) throw partial('typing', i, chars.length); // whole key strokes only
        await key(HID[chars[i]].u, HID[chars[i]].s);
      }
    },
    key: async name => { const u = KEYS[name.toLowerCase()]; if (!u) throw new StepError('bad_key', `unknown key ${name}`); await key(u); },
    button: async name => { send(4, { button: name }); await sleep(60); },
    paused,
    now: () => performance.now(),
    sleep,
    close,
  };
}

// ---------- reclaiming an abandoned lease ----------
// Called under the device command lock. Record the previous lease before replacing it.
const DEFAULT_IDLE_MIN = 30;
function idleWindowMs() {
  const raw = process.env.SIMOPS_RECLAIM_IDLE_MIN;
  return (raw === undefined || raw === '' ? DEFAULT_IDLE_MIN : Number(raw)) * 60000;
}
const pendingGoneFor = udid => lease => pendingHelperGone({ ...lease, udid },
  { alive, identity: pid => processIdentity(pid, udid, lease.helper_command), readState: () => helperState(udid) });
function reclaimReasons(o, lease) {
  const check = reclaimCheck(lease, { base: stateDir(), udid: o.udid, alive, startOf: processStart, clock: START_CLOCK, idleMs: idleWindowMs(), pendingGone: pendingGoneFor(o.udid) });
  if (!check.ok)
    throw Object.assign(new Error(`device leased by "${lease.owner}" since ${lease.acquired_at}; not reclaimed because: ${check.failed.join('; ')}. ${lease.owner === o.owner && lease.note
      ? `This is your own task: finish it with release --udid ${o.udid} --owner ${o.owner} --note "${lease.note}"${lease.work ? ` --work "${lease.work}"` : ''}, then hold again` : 'Wait for the owner to release the device'}`),
      { exit: EXIT.busy, busy: true, holder: { ...lease, note: lease.note ?? '' }, reclaim: { refused: check.failed, passed: check.passed } });
  return check.passed;
}

function recordReclaim(o, lease, reasons) {
  const reclaimed = { from_owner: lease.owner, lease_acquired_at: lease.acquired_at ?? null, helper_pid: lease.helper_pid, reasons };
  // Record first: an unlogged takeover is not allowed.
  fs.appendFileSync(path.join(stateDir(), 'runs.jsonl'), JSON.stringify({
    at: new Date().toISOString(), udid: o.udid, owner: o.owner, event: 'reclaim', command: o._, ...reclaimed, previous_lease: lease,
  }) + '\n', { mode: 0o600 });
  return reclaimed;
}

// ---------- commands ----------

async function cmdDoctor(o) {
  const ss = findServeSim();
  const report = {
    node: process.version,
    node_ok: Number(process.versions.node.split('.')[0]) >= 22,
    xcode: (() => { try { return execFileSync('xcodebuild', ['-version'], { encoding: 'utf8', timeout: 10000 }).split('\n')[0]; } catch { return null; } })(),
    booted: (() => { try { return bootedDevices(); } catch { return []; } })(),
    serve_sim: ss ? { from: ss.from, path: path.resolve(ss.pre[0] ?? ss.cmd) } : null,
    ...(ss ? {} : { serve_sim_missing: missingServeSim() }),
    state_dir: '$SIMOPS_STATE_DIR or $XDG_STATE_HOME/browser-sim-ops',
  };
  if (o.udid) {
    // Separate facts: helper process/health, AX readability, lease, pause.
    // Whether a user's client actually shows the mirror is not observable here.
    let h = null, helper;
    try { h = await helperFor(o.udid); helper = h ? { state: 'healthy', pid: h.pid, url: h.url } : { state: 'absent' }; }
    catch (e) { helper = { state: 'unhealthy', error: e.message }; }
    let ax = { state: 'not_checked' };
    if (h) {
      const a = performance.now();
      try {
        const read = axReader(o.udid, fetchAx(h));
        try {
          const snap = flattenAx(await read());
          ax = { state: 'readable', elements: snap.elements.length };
        } finally { if (read.tried()) ax.app_ax = read.tried(); }
      } catch (e) { ax = { state: e.code === 'bad_snapshot' ? 'no_valid_screen' : 'unreadable', error: e.message, ...(ax.app_ax ? { app_ax: ax.app_ax } : {}) }; }
      ax.ms = Math.round(performance.now() - a);
    }
    report.device = {
      udid: o.udid, helper, ax, lease: readJson(leaseFile(o.udid)), paused: fs.existsSync(pauseFile(o.udid)),
      client_view: { state: 'unknown', note: 'helper health and AX do not show what a client displays; check the mirror or panel with that client\'s own screenshot tool' },
    };
  }
  report.ready = report.node_ok && !!report.xcode && !!ss;
  out(report);
  if (!report.ready) process.exitCode = EXIT.failed;
}

function newLease(o) {
  return { owner: o.owner, udid: o.udid, acquired_at: new Date().toISOString(), started_helper: false, helper_pid: null };
}

// Readers see either complete version, including when a replacement write fails.
function replaceLease(file, lease) {
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(lease, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function taskMatches(lease, o) {
  return lease.owner === o.owner && lease.note === o.note && (lease.work ?? '') === o.work;
}

// Several tasks may share one owner name, so the owner alone does not say whose device this is.
// A dispatcher passes the rest in the environment. The console's own name is shared by all its tasks.
const SHARED_OWNER = '锋远总控';
const given = key => process.env[key] !== undefined;
const dispatched = () => !!process.env.FY_SIM_WORK || given('FY_TASK_CONTEXT');
const declares = () => given('FY_SIM_NOTE') || given('FY_SIM_WORK');
const sessionOwner = owner => owner.startsWith('fy-'); // unique per session, so the name alone identifies it

/** Why the recorded holder process is not (provably) the one that took this lease; null when it is. */
function holderProblem(lease) {
  const pid = lease.holder_pid;
  if (pid === undefined || pid === null) return process.env.FY_SIM_WORK ? 'the lease records no holder process' : null;
  if (!alive(pid)) return `holder pid ${pid} has exited or is invalid`;
  const now = processStart(pid);
  if (!now || !lease.holder_started) return `the start time of holder pid ${pid} cannot be compared`;
  return now === lease.holder_started ? null : `holder pid ${pid} is now another process`;
}

/** Call under the device lock, before any change. Refuses a caller whose task is not the one on the lease.
 * A lease of another owner is left to each command's own rule (reclaim or refuse), except for dispatched callers.
 * An exited holder never makes a lease weaker here: only release (all fields) or a new hold moves the device on. */
function checkTask(o, lease) {
  const guard = o._ === 'guard', strict = dispatched() || (guard && (sessionOwner(o.owner) || o['require-lease'] === 'yes'));
  const refuse = why => Object.assign(new Error(`${why}; nothing was changed`), { exit: EXIT.busy, ...(lease ? { busy: true, holder: lease } : {}) });
  if ((dispatched() || guard) && process.env.FY_SIM_OWNER && process.env.FY_SIM_OWNER !== o.owner)
    throw usage(`--owner "${o.owner}" differs from FY_SIM_OWNER "${process.env.FY_SIM_OWNER}"`);
  if (!lease) {
    if (strict && o._ !== 'stop') throw refuse('no lease for this task on this device; it was released or never registered (hold registers it)');
    return;
  }
  if (lease.owner !== o.owner) {
    if (strict || guard) throw refuse(`device leased by "${lease.owner}"`);
    return;
  }
  if ((strict || guard) && String(lease.udid).toUpperCase() !== o.udid) throw refuse('the lease does not name this device');
  const whole = dispatched() || declares() || (guard && !sessionOwner(o.owner)); // every field on the lease must be passed
  for (const [key, field] of [['FY_SIM_NOTE', 'note'], ['FY_SIM_WORK', 'work']]) {
    const held = lease[field] ?? '';
    if (given(key) ? process.env[key] !== held : whole && held)
      throw refuse(`device leased by another task of "${lease.owner}" (${field} "${held}", this call has ${given(key) ? `${key} "${process.env[key]}"` : `no ${key}`}); if it is this task, pass the same FY_SIM_NOTE and FY_SIM_WORK`);
  }
  const problem = strict ? holderProblem(lease) : null;
  if (problem) throw refuse(problem);
}
/** The shared console name on a task's lease, from a caller that did not say which task it is (the console's workbench does this). */
const undeclared = (o, lease) => o.owner === SHARED_OWNER && lease?.owner === o.owner && !!(lease.note || lease.work) && !dispatched() && !declares();
const undeclaredError = (o, lease) => Object.assign(new Error(`this device is held for task "${lease.note ?? ''}"${lease.work ? ` (work "${lease.work}")` : ''} of "${o.owner}"; if that is this task, pass the same FY_SIM_NOTE and FY_SIM_WORK; nothing was changed`),
  { exit: EXIT.busy, busy: true, holder: lease });

/** Hold the device lock for an outside caller (install, boot, cleanup): identity is checked under the lock, one
 * JSON line says ok, and the lock stays until stdin ends. It never creates or changes a lease and starts nothing. */
async function cmdGuard(o) {
  const file = leaseFile(o.udid), lease = readJson(file);
  if (!lease && fs.existsSync(file)) throw Object.assign(new Error('lease file is unreadable or invalid; inspect it before proceeding'), { exit: EXIT.busy });
  checkTask(o, lease);
  process.stdout.on('error', () => {}); // the caller is gone: stdin ends too, and the lock must still be released
  const hup = () => process.emit('SIGTERM');
  process.on('SIGHUP', hup);
  try {
    await new Promise(resolve => {
      interrupt.waiters.add(resolve);
      for (const event of ['end', 'close', 'error']) process.stdin.once(event, resolve);
      process.stdin.resume();
      out({ ok: true, udid: o.udid, owner: o.owner, lease: !!lease });
      if (interrupt.hit) resolve();
    });
  } finally { process.off('SIGHUP', hup); process.stdin.destroy(); }
  if (interrupt.hit) process.exitCode = EXIT.failed;
}

function cmdHold(o) {
  const file = leaseFile(o.udid);
  let lease = readJson(file);
  if (!lease && fs.existsSync(file)) throw new Error('invalid lease file; not taking over');
  // Without --holder-pid no process is recorded: the caller is often a shell that exits at once,
  // so its exit proves nothing. Such a task stays held until it has been idle for the idle window.
  const pid = o['holder-pid'] === undefined ? null : Number(o['holder-pid']);
  if (pid !== null && (!/^\d+$/.test(o['holder-pid']) || !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647))
    throw usage('--holder-pid must be a process ID greater than 1');
  const reentered = !!lease && taskMatches(lease, o);
  const conflict = lease && !reentered && (lease.owner !== o.owner || lease.note);
  // A dispatched process is registered by its dispatcher. It may re-enter its own task, not put itself on a device that has moved on.
  if (!reentered && (process.env.FY_SIM_WORK || (conflict && lease.owner === o.owner && dispatched())))
    throw Object.assign(new Error(`${lease ? `device leased by another task of "${lease.owner}"` : 'this task no longer has a lease on this device'}; a dispatched call cannot register or replace it`),
      { exit: EXIT.busy, ...(lease ? { busy: true, holder: lease } : {}) });
  const reasons = conflict ? reclaimReasons(o, lease) : null;
  const started = pid === null ? null : processStart(pid);
  if (pid !== null && !started) throw new Error(`cannot establish start time of holder pid ${pid}; task lease unchanged`);
  const reclaimed = reasons && recordReclaim(o, lease, reasons);
  if (reclaimed && (lease.owner !== o.owner || !(lease.started_helper || lease.start_pending))) lease = null;
  const { holder_pid, holder_started, held_at, ...base } = lease ?? newLease(o);
  // A view this owner already had open (e.g. the console's workbench) is not part of the task: release gives it back.
  if (lease?.started_helper && !lease.note) base.view_before = true;
  replaceLease(file, { ...base, note: o.note, work: o.work,
    ...(pid === null ? { held_at: new Date().toISOString() } : { holder_pid: pid, holder_started: started }) });
  out({ ok: true, udid: o.udid, owner: o.owner, note: o.note, work: o.work, reentered, ...(reclaimed && { reclaimed }) });
}

/** Stop the helper this lease started (never a borrowed one); throws when that cannot be proven. */
async function endHelper(o, lease) {
  const helper = await stopOwnedHelper(lease, {
    alive, identity: pid => processIdentity(pid, o.udid, lease.helper_command), startOf: processStart, clock: START_CLOCK, readState: () => helperState(o.udid),
    terminate: pid => process.kill(pid, 'SIGTERM'), sleep, pendingGone: pendingGoneFor(o.udid),
  });
  if (lease.start_pending) fs.appendFileSync(path.join(stateDir(), 'runs.jsonl'), JSON.stringify({ at: new Date().toISOString(), udid: o.udid, owner: o.owner, event: 'clear_start_pending', command: o._, reason: helper, previous_lease: lease }) + '\n', { mode: 0o600 });
  return helper;
}

async function cmdRelease(o) {
  const file = leaseFile(o.udid);
  const lease = readJson(file);
  if (!lease && fs.existsSync(file)) throw new Error('invalid lease file; not releasing');
  if (!lease || !taskMatches(lease, o)) {
    out({ ok: true, released: false, reason: lease ? 'task_mismatch' : 'no_lease' });
    return;
  }
  const { note, work, holder_pid, holder_started, held_at, view_before, ...view } = lease;
  if (view_before && lease.started_helper && alive(lease.helper_pid)) {
    replaceLease(file, view);
    out({ ok: true, released: true, helper: 'kept (view was open before the task)' });
    return;
  }
  let helper;
  try { helper = await endHelper(o, lease); }
  catch (e) {
    // The task ends, but the helper stays on record until its exit is proven: the device is not free yet.
    replaceLease(file, view);
    out({ ok: true, released: true, helper_error: e.message });
    return;
  }
  fs.rmSync(file);
  out({ ok: true, released: true, helper });
}

async function cmdStart(o) {
  need(o, 'udid', 'owner');
  const lf = leaseFile(o.udid);
  const busy = l => Object.assign(new Error(`device leased by "${l.owner}" since ${l.acquired_at}; ask that owner to stop, do not take over`), { exit: EXIT.busy, busy: true, holder: l });
  let lease = readJson(lf), created = false, reclaimed = null;
  if (!lease && fs.existsSync(lf)) throw new Error('lease file is unreadable or invalid; inspect it before proceeding');
  checkTask(o, lease);
  if (undeclared(o, lease)) {
    // Only look at the view the task already has: no new helper, no lease or device change.
    const view = await helperFor(o.udid, lease.helper_command);
    if (!view) throw undeclaredError(o, lease);
    out({ status: 'ok', view_only: true, reused_helper: true, started_helper: false, helper_pid: view.pid, url: view.url });
    return;
  }
  const reasons = lease && lease.owner !== o.owner ? reclaimReasons(o, lease) : null;
  if (!bootedDevices().some(d => d.udid === o.udid)) throw Object.assign(new Error(`simulator ${o.udid} is not booted`), { exit: EXIT.failed });
  if (reasons) { reclaimed = recordReclaim(o, lease, reasons); lease = null; }
  if (lease?.start_pending) {
    // Same owner: clear an unfinished start only when no helper can be running for it; record it first.
    const g = pendingGoneFor(o.udid)(lease);
    if (!g.ok) throw new Error(`previous helper start outcome is unknown (${g.why}); inspect state before starting again`);
    fs.appendFileSync(path.join(stateDir(), 'runs.jsonl'), JSON.stringify({ at: new Date().toISOString(), udid: o.udid, owner: o.owner, event: 'clear_start_pending', command: 'start', reason: g.why, previous_lease: lease }) + '\n', { mode: 0o600 });
    lease = { ...lease, start_pending: false, started_helper: false, helper_pid: null, helper_started: null, helper_command: null };
    replaceLease(lf, lease);
  }
  if (!lease) {
    // Claim atomically before touching the device; a concurrent start loses here.
    lease = newLease(o);
    try {
      if (reclaimed) replaceLease(lf, lease);
      else fs.writeFileSync(lf, JSON.stringify(lease, null, 2), { flag: 'wx', mode: 0o600 });
      created = true;
    }
    catch (e) { if (e.code !== 'EEXIST') throw e; const other = readJson(lf); if (other?.owner !== o.owner) throw busy(other ?? { owner: 'unknown' }); lease = other; }
  }
  const t0 = performance.now();
  let h, startedNow = false, attempted = false, helperCommand = lease.helper_command;
  try {
    if (lease.started_helper && (!Number.isInteger(lease.helper_pid) || lease.helper_pid <= 1))
      throw new Error('invalid owned helper PID; lease retained');
    if (lease.started_helper && alive(lease.helper_pid)) {
      const currentStart = lease.helper_started && lease.start_clock === START_CLOCK ? processStart(lease.helper_pid) : null;
      if (lease.helper_started && !currentStart) throw new Error('cannot compare owned helper start time; lease retained');
      if ((!currentStart || currentStart === lease.helper_started) && processIdentity(lease.helper_pid, o.udid, helperCommand) !== 'serve-sim')
        throw new Error('owned PID is still alive but cannot be identified; lease retained');
    }
    h = await helperFor(o.udid, helperCommand);
    if (lease.started_helper && !['gone', 'other'].includes(processIdentity(lease.helper_pid, o.udid, helperCommand)) && (!h || h.pid !== lease.helper_pid))
      throw new Error('owned PID is still alive but helper identity changed or metadata is missing; lease retained');
    if (!h) {
      const source = findServeSim();
      // Nothing was launched, so no unfinished start may be left on the lease.
      if (!source) throw Object.assign(new Error(missingServeSim()), { exit: EXIT.failed });
      helperCommand = path.resolve(source.pre[0] ?? source.cmd);
      attempted = true;
      replaceLease(lf, { ...lease, start_pending: true, helper_command: helperCommand });
      const r = serveSim(['--detach', '-q', o.udid], { source });
      if (r.status !== 0) throw Object.assign(new Error(`serve-sim start failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`), { exit: EXIT.failed });
      for (let i = 0; i < 50 && !(h = await helperFor(o.udid, helperCommand)); i++) await sleep(100);
      if (!h) throw Object.assign(new Error('serve-sim helper did not become healthy'), { exit: EXIT.failed });
      startedNow = true;
    }
  } catch (e) {
    if (attempted) {
      const st = helperState(o.udid);
      const known = st?.device === o.udid && !['gone', 'other'].includes(processIdentity(st.pid, o.udid, helperCommand));
      replaceLease(lf, { ...lease, start_pending: !known, started_helper: known, helper_pid: known ? st.pid : null,
        helper_started: known ? processStart(st.pid) : null, start_clock: START_CLOCK, helper_command: helperCommand });
    } else if (created) fs.rmSync(lf, { force: true });
    throw e;
  }
  // We own the helper only if we started it, or it is still the very process we started earlier.
  // Same PID is not enough when a start time was recorded: it must be the same process instance.
  const hStarted = processStart(h.pid);
  if (!startedNow && lease.started_helper && lease.helper_pid === h.pid && lease.helper_started && lease.start_clock === START_CLOCK && !hStarted)
    throw new Error(`cannot read the start time of owned helper pid ${h.pid}; lease retained`);
  const sameInstance = lease.started_helper && lease.helper_pid === h.pid &&
    (!lease.helper_started || lease.start_clock !== START_CLOCK || lease.helper_started === hStarted);
  const owns = startedNow || sameInstance;
  if (lease.start_pending) throw new Error('previous start outcome remains unknown; inspect it before reusing this lease');
  const rec = { ...lease, start_pending: false, started_helper: owns, helper_pid: owns ? h.pid : null,
    helper_started: owns ? hStarted : null, start_clock: START_CLOCK, helper_command: owns ? helperCommand : null };
  replaceLease(lf, rec);
  // Apps are readable only while app accessibility is on; a clean XCUITest run turns it off (S1-49).
  const appAx = appAxOn(o.udid, stateDir());
  out({ status: 'ok', ...(reclaimed ? { reclaimed } : {}), reused_helper: !startedNow, started_helper: owns, helper_pid: h.pid, url: h.url, start_ms: Math.round(performance.now() - t0), app_ax: appAx });
}

async function cmdAx(o) {
  need(o, 'udid');
  const limit = o.limit === undefined ? 60 : Number(o.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw usage('--limit must be a positive safe integer');
  const h = await helperFor(o.udid);
  if (!h) throw Object.assign(new Error('no serve-sim helper for this UDID; run start first'), { exit: EXIT.failed });
  const t0 = performance.now();
  const read = axReader(o.udid, fetchAx(h));
  const raw = await read();
  const fg = await (await fetch(`${h.http}/foreground`, { signal: AbortSignal.timeout(5000) })).json().catch(() => ({}));
  if (read.tried()?.state === 'failed' && !validAx(raw)) throw new Error(`AX response has no valid screen frame; turning app accessibility on failed: ${read.tried().error}`);
  out({ foreground: fg.bundleId ?? null, ax_ms: Math.round(performance.now() - t0), ...(read.tried() ? { app_ax: read.tried() } : {}), ...summarize(flattenAx(raw), limit, null, limit) });
}

function readPlan(o) {
  let plan;
  try { plan = JSON.parse(o.plan === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(o.plan, 'utf8')); }
  catch (e) { throw usage(`cannot read plan: ${e.message}`); }
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw usage('plan must be an object');
  if (Object.hasOwn(plan, 'udid')) {
    plan.udid = normalizeUdid(plan.udid);
    if (o.udid && plan.udid !== o.udid) throw usage('plan.udid differs from --udid');
  }
  if (o.udid) plan.udid = o.udid;
  return plan;
}
/** bad_plan -> usage error that keeps which step / field failed. */
function planError(e) {
  return Object.assign(usage(e.message), e.step !== undefined ? { step: e.step } : {}, e.field ? { field: e.field } : {});
}

/** Offline: the same validation run applies, without device, lease or lock. */
function cmdCheck(o) {
  need(o, 'plan');
  const plan = readPlan(o);
  let steps;
  try { steps = validatePlan({ ...plan, udid: plan.udid ?? 'check' }); } catch (e) { throw planError(e); }
  out({ status: 'ok', steps: steps.length, commit: steps.some(s => s.commit), strict_commit: plan.strict_commit === true,
    ...(plan.udid ? { udid: plan.udid } : { note: '没有校验设备号' }) });
}

/** Read and validate the plan before any lock is taken (stdin may block). */
function preparePlan(o) {
  need(o, 'udid', 'owner', 'plan');
  if (typeof WebSocket !== 'function')
    throw Object.assign(new Error(`Node ${process.version} has no global WebSocket; Node 22 or newer is required`), { exit: EXIT.failed });
  const plan = readPlan(o);
  try { validatePlan(plan); } catch (e) { throw planError(e); }
  return plan;
}

async function cmdRun(o, plan) {
  const lf = leaseFile(o.udid);
  const lease = readJson(lf);
  if (!lease) throw Object.assign(new Error(fs.existsSync(lf) ? 'lease file is unreadable or invalid; inspect it before proceeding' : 'no lease for this device; run start first'), { exit: EXIT.busy });
  checkTask(o, lease);
  if (undeclared(o, lease)) throw undeclaredError(o, lease);
  let reclaimed = null;
  if (lease.owner !== o.owner) {
    reclaimed = recordReclaim(o, lease, reclaimReasons(o, lease));
    // The new lease borrows whatever helper runs now; it never owns one.
    replaceLease(lf, { ...newLease(o), start_pending: false, helper_started: null, start_clock: START_CLOCK, helper_command: null });
  }
  if (o['pause-file']) process.env.SIMOPS_PAUSE_FILE = o['pause-file'];
  const h = await helperFor(o.udid);
  if (!h) throw Object.assign(new Error(`serve-sim helper not running for this UDID; run start again${reclaimed ? ` (lease reclaimed from "${reclaimed.from_owner}" and now held by "${o.owner}")` : ''}`), { exit: EXIT.failed, ...(reclaimed ? { reclaimed } : {}) });
  const t = await openTransport(h, pauseFile(o.udid));
  activeTransport = t;
  t.readAx = axReader(o.udid, t.readAx);
  let result;
  try { result = await runPlan(plan, t); }
  catch (e) { if (e.code === 'bad_plan') throw usage(e.message); throw e; }
  finally { activeTransport = null; t.close(); }
  if (t.readAx.tried()) result.app_ax = t.readAx.tried();
  if (o.screenshot && interrupt.hit) result.screenshot = { skipped: 'interrupted' };
  else if (o.screenshot && o.screenshot !== true) {
    const a = performance.now();
    const r = spawnSync('xcrun', ['simctl', 'io', o.udid, 'screenshot', o.screenshot], { encoding: 'utf8', timeout: 10000 });
    result.screenshot = r.status === 0 ? { path: o.screenshot, ms: Math.round(performance.now() - a) } : { error: r.stderr.trim() };
  }
  try {
    fs.appendFileSync(path.join(stateDir(), 'runs.jsonl'), JSON.stringify({
      at: new Date().toISOString(), udid: o.udid, owner: o.owner, status: result.status, total_ms: result.total_ms,
      ax_reads: result.ax_reads, actions: result.actions, actions_attempted: result.actions_attempted, error: result.error?.code ?? null,
      steps: result.steps.map(s => ({ i: s.i, kind: s.kind, ms: s.ms })),
    }) + '\n', { mode: 0o600 });
  } catch { /* logging is best effort */ }
  out(reclaimed ? { reclaimed, ...result } : result);
  process.exitCode = EXIT[result.status] ?? EXIT.failed;
}

function cmdPause(o, on) {
  need(o, 'udid');
  const f = pauseFile(o.udid);
  if (on) fs.writeFileSync(f, new Date().toISOString()); else fs.rmSync(f, { force: true });
  out({ status: 'ok', paused: on });
}

async function cmdStop(o) {
  need(o, 'udid', 'owner');
  const lf = leaseFile(o.udid);
  const lease = readJson(lf);
  if (!lease) {
    if (fs.existsSync(lf)) throw new Error('invalid lease file; not releasing');
    out({ status: 'ok', note: 'no lease held; nothing released' }); return;
  }
  if (lease.owner !== o.owner) throw Object.assign(new Error(`lease belongs to "${lease.owner}"; not releasing`), { exit: EXIT.busy });
  checkTask(o, lease);
  if (undeclared(o, lease)) {
    out({ status: 'ok', helper: 'kept (it belongs to the task on this device)', lease: 'task retained' }); return;
  }
  const helper = await endHelper(o, lease);
  const res = { status: 'ok', helper };
  if (lease.note) {
    replaceLease(lf, { ...lease, started_helper: false, helper_pid: null, helper_started: null,
      start_clock: null, helper_command: null, start_pending: false });
    res.lease = 'task retained';
  } else {
    fs.rmSync(lf, { force: true });
    res.lease = 'released';
  }
  // A user pause is deliberately left in place; only the user lifts it (resume).
  if (fs.existsSync(pauseFile(o.udid))) res.note = 'device is still paused by the user';
  out(res);
}

// ---------- help ----------

const HELP = {
  doctor: 'doctor [--udid U]\n  只查依赖与设备状态，不登记、不启动。顶层 node/xcode/booted/serve_sim/ready；带 --udid 加 device.helper/ax/lease/paused。',
  start: 'start --udid U --owner NAME\n  复用或启动 serve-sim 并登记占用。收尾：只 start 过的用 stop。',
  hold: 'hold --udid U --owner NAME --note N [--work W] [--holder-pid PID]\n  只装包或跑 XCTest 时登记（关机也可）。同 owner+note+work 可重入；无 --holder-pid 时空闲 SIMOPS_RECLAIM_IDLE_MIN（默认 30）分钟后可被收回。',
  release: 'release --udid U --owner NAME --note N [--work W]\n  归还登记并关掉本 owner 启动的 helper；三项不匹配时退出 0、released:false。',
  ax: 'ax --udid U [--limit N]\n  读一次界面：类型|label|id=..|x,y,w,h。',
  check: 'check --plan FILE|- [--udid U]\n  离线校验计划格式，不碰设备、登记或锁。',
  guard: 'guard --udid U --owner NAME [--require-lease yes]\n  持设备锁到 stdin 关闭；stdout 出现 {"ok":true,...} 才动手。不建登记、不启动设备。',
  run: 'run --udid U --owner NAME --plan FILE|- [--screenshot OUT.png] [--pause-file F]\n  执行 1-20 步已确认的计划；改动计划后先 check。',
  stop: 'stop --udid U --owner NAME\n  只关自己启动的 helper；有任务登记就留着。不关模拟器和浏览器页。',
  unlock: 'unlock --udid U --owner NAME\n  只移除持锁进程已退出的锁；之后先核清上次 run 最后一个动作的结果。',
  pause: 'pause --udid U\n  在下一检查点暂停。',
  resume: 'resume --udid U\n  只有用户明确要求才解除暂停。',
};
const HELP_FOOT = [
  '退出码：0 ok，1 failed，2 参数/计划错，3 unknown（只核验不重发），4 SIM_BUSY 或登记不符，5 paused。',
  '派发变量：FY_SIM_OWNER、FY_SIM_NOTE、FY_SIM_WORK、FY_TASK_CONTEXT（start/run/stop/guard 在锁内核对）。',
  '状态目录：SIMOPS_STATE_DIR；serve-sim：SIMOPS_SERVE_SIM。细则见本技能 SKILL.md 与 references/。',
].join('\n');
function cmdHelp(o) {
  const t = o.topic, alias = Object.hasOwn(HELP, t ?? '') ? t : null;
  const body = alias
    ? `usage: simops.mjs ${HELP[alias]}`
    : `usage: simops.mjs <command> [options]\n\n${Object.values(HELP).map(h => '  ' + h.split('\n')[0]).join('\n')}\n\n每个命令：simops.mjs <command> --help`;
  process.stdout.write(`${body}\n\n${HELP_FOOT}\n`);
  if (t && !alias) process.exitCode = EXIT.usage;
}

// ---------- main ----------

const o = (() => { try { return parseArgs(process.argv.slice(2)); } catch (e) { return { _: 'error', err: e }; } })();
function cmdUnlock(o) {
  need(o, 'udid', 'owner');
  out(unlockStale(stateDir(), o.udid, o.owner, { alive, startOf: processStart, clock: START_CLOCK }));
}

const table = { doctor: cmdDoctor, check: cmdCheck, start: cmdStart, hold: cmdHold, release: cmdRelease, ax: cmdAx, run: cmdRun, stop: cmdStop, guard: cmdGuard, unlock: cmdUnlock, help: cmdHelp, pause: x => cmdPause(x, true), resume: x => cmdPause(x, false) };
let untrap = null, releaseLock = null;
try {
  if (o.err) throw o.err;
  if (o.udid !== undefined) o.udid = normalizeUdid(o.udid);
  if (o._ === 'hold' || o._ === 'release') {
    if (!o.note?.trim()) throw usage('--note must be non-empty');
    o.work ??= '';
  }
  if (o['require-lease'] !== undefined && o['require-lease'] !== 'yes') throw usage('--require-lease only accepts yes');
  const fn = table[o._];
  if (!fn) throw usage(`usage: simops.mjs <${Object.keys(table).join('|')}> [--udid U] [--owner NAME] [--plan FILE|-]`);
  if (['start', 'run', 'stop', 'hold', 'release', 'guard'].includes(o._)) {
    need(o, 'udid', 'owner');
    const plan = o._ === 'run' ? preparePlan(o) : null;
    untrap = trapSignals(() => {
      let cleanupError;
      try { releaseLock?.(); } catch (e) { cleanupError = e.message; }
      out({ status: 'error', ...(cleanupError ? { lock_cleanup_error: cleanupError } : {}), error: `second interrupt during ${o._}; exited before it finished. ${o._ === 'run'
        ? 'The outcome of the last action is unknown: verify it, do not resend.' : 'Inspect the lease and helper before continuing.'}` });
      process.exit(o._ === 'run' ? EXIT.unknown : EXIT.failed);
    });
    await withDeviceLock(stateDir(), o.udid, o._, o.owner, release => { releaseLock = release; return fn(o, plan); }, { started: processStart(process.pid), start_clock: START_CLOCK });
  } else await fn(o);
} catch (e) {
  // 设备被别人占着或有命令在跑：写明 SIM_BUSY（JSON 的 state，外加 stderr 一行），调用方据此等着、空出后重试，不问人。
  if (e.busy) process.stderr.write(`SIM_BUSY ${o.udid ?? ''}`.trim() + '\n');
  out({ status: 'error', ...(e.busy ? { state: 'SIM_BUSY' } : {}), error: e.message, ...(e.step !== undefined ? { step: e.step } : {}), ...(e.field ? { field: e.field } : {}), ...(e.holder ? { holder: e.holder } : {}), ...(e.reclaim ? { reclaim: e.reclaim } : {}), ...(e.reclaimed ? { reclaimed: e.reclaimed } : {}) });
  process.exitCode = e.exit ?? EXIT.failed;
} finally { untrap?.(); }
