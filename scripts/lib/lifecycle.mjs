import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const readHolder = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'holder.json'), 'utf8')); } catch { return null; } };

// All changes to a device's lock name share this short, synchronous gate.
// Hard interruption leaves it closed; do not recursively invent stale-gate recovery.
function transition(base, udid, fn) {
  const dir = path.join(base, 'locks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gate = path.join(dir, `${udid}.transition`);
  try { fs.mkdirSync(gate, { mode: 0o700 }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw Object.assign(new Error(`lock transition in progress or interrupted: ${gate}; retry after the command exits. If it persists, confirm all device commands have stopped before manually removing this gate`), { exit: 4, busy: true });
  }
  try { return fn(path.join(dir, udid)); }
  finally { fs.rmdirSync(gate); }
}

// Cooperative lock for every mutating CLI command, including the same owner.
// A crash leaves a visible lock: never infer permission to take over from age.
export async function withDeviceLock(base, udid, command, owner, fn, instance = {}) {
  const token = randomUUID();
  transition(base, udid, lock => {
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      throw Object.assign(new Error(`device command in progress or stale lock: ${lock}; if its holder process has exited, run "unlock" as the same owner (it checks the holder first)`), { exit: 4, busy: true });
    }
    try {
      fs.writeFileSync(path.join(lock, 'holder.json'), JSON.stringify({ token, pid: process.pid, started: instance.started ?? null, start_clock: instance.start_clock ?? null, command, owner, at: new Date().toISOString() }), { mode: 0o600 });
    } catch (e) { fs.rmSync(lock, { recursive: true, force: true }); throw e; }
  });
  const release = () => transition(base, udid, lock => {
    if (readHolder(lock)?.token === token) fs.rmSync(lock, { recursive: true, force: true });
  });
  try { return await fn(release); }
  finally { release(); }
}

// Only the recorded owner may remove a stale lock, after proving the holder
// instance exited. Acquisition and release cannot change it during this check.
export function unlockStale(base, udid, owner, { alive, startOf, clock }) {
  return transition(base, udid, lock => {
    if (!fs.existsSync(lock)) return { status: 'ok', note: 'no lock present' };
    const holder = readHolder(lock);
    if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 1)
      throw Object.assign(new Error('lock has no readable holder; inspect it manually and confirm no command is running before removing it'), { exit: 4 });
    if (holder.owner !== owner)
      throw Object.assign(new Error(`lock belongs to "${holder.owner}"; only that owner may unlock it`), { exit: 4, holder });
    if (holder.pid === process.pid) throw Object.assign(new Error('lock is held by this process'), { exit: 4 });
    if (alive(holder.pid)) {
      const now = holder.start_clock === clock ? startOf(holder.pid) : null;
      if (!holder.started || !now || now === holder.started)
        throw Object.assign(new Error(`holder pid ${holder.pid} is ${holder.started && now ? 'still the same running process' : 'alive and its start time cannot be compared'}; not unlocking`), { exit: 4, holder });
    }
    fs.rmSync(lock, { recursive: true, force: true });
    return {
      status: 'ok', removed: holder,
      note: `previous "${holder.command}" was interrupted; if it was a run, verify the outcome of its last action before running again (do not resend a commit)`,
    };
  });
}

// A failed health request is not process-exit evidence. Terminate only the
// recorded PID, only while it is still serve-sim with matching device
// metadata; a recycled PID or a replacement helper is never signalled.
// identity(pid) -> 'gone' | 'serve-sim' | 'other' | 'unknown'.
export async function stopOwnedHelper(lease, { alive, identity, readState, terminate, sleep, startOf = () => null, clock = null, pendingGone = null }) {
  if (lease.start_pending) {
    const g = pendingGone?.(lease);
    if (g?.ok) return `start never completed; ${g.why}`;
    throw new Error(`previous helper start outcome is unknown${g ? ` (${g.why})` : ''}; inspect helper state/process before releasing the lease`);
  }
  if (!lease.started_helper) return 'kept (not started by this owner)';
  const pid = lease.helper_pid;
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('invalid owned helper PID; lease retained');
  if (!alive(pid)) return `already exited; pid ${pid}`;
  // Compare start times only when both were read the same way (see START_CLOCK).
  const nowStarted = lease.helper_started && lease.start_clock === clock ? startOf(pid) : null;
  if (lease.helper_started && !nowStarted)
    throw new Error(`cannot compare the start time of owned helper pid ${pid}; lease retained`);
  if (nowStarted && nowStarted !== lease.helper_started)
    return `already exited; pid ${pid} now belongs to a newer process and was not signalled`;
  const who = identity(pid);
  if (who === 'gone') return `already exited; pid ${pid}`;
  if (who !== 'serve-sim') throw new Error(`cannot confirm pid ${pid} is still serve-sim; lease retained`);
  const current = readState();
  if (current?.pid !== pid || current?.device !== lease.udid)
    throw new Error('owned PID is still alive but helper identity changed or metadata is missing; lease retained');
  terminate(pid);
  for (let i = 0; i < 50; i++) {
    if (!alive(pid) || identity(pid) === 'gone') return `stopped; pid ${pid} verified exited`;
    const after = nowStarted ? startOf(pid) : null;
    if (after && after !== nowStarted) return `stopped; pid ${pid} verified exited`;
    await sleep(100);
  }
  throw new Error(`helper pid ${pid} is still running; lease retained`);
}

// A start that never finished (start_pending) is resolved only when no helper can
// be running for it: the recorded PID and the PID in serve-sim's state file for
// this device are each gone or provably another program; an unidentifiable live
// process counts as running. Returns { ok, why }.
export function pendingHelperGone(lease, { alive, identity, readState }) {
  const pids = [];
  if (Number.isInteger(lease.helper_pid) && lease.helper_pid > 1) pids.push(['recorded helper', lease.helper_pid]);
  let st = null;
  try { st = readState(); } catch (e) { return { ok: false, why: `cannot read serve-sim state: ${e.message}` }; }
  if (st && st.device === lease.udid && Number.isInteger(st.pid) && st.pid > 1 && st.pid !== lease.helper_pid) pids.push(['serve-sim state', st.pid]);
  for (const [what, pid] of pids) {
    if (!alive(pid)) continue;
    const who = identity(pid);
    if (who !== 'gone' && who !== 'other') return { ok: false, why: `${what} pid ${pid} is alive and ${who === 'serve-sim' ? 'is serve-sim' : 'cannot be identified'}` };
  }
  return { ok: true, why: pids.length ? `helper start never completed and ${pids.map(([w, p]) => `${w} pid ${p}`).join(', ')} is not serve-sim any more` : 'helper start never completed: no helper pid recorded and no serve-sim state for this device' };
}

// A lease of another owner is reclaimed only when every check proves nobody
// is using it; anything that cannot be decided counts as "in use".
// Returns { ok, passed: [...], failed: [...] } with one plain reason per check.
export function reclaimCheck(lease, { base, udid, alive, startOf, clock, idleMs, now = Date.now(), pendingGone = null }) {
  const passed = [], failed = [];
  const check = (ok, why) => (ok ? passed : failed).push(why);
  if (lease.holder_pid != null) {
    const pid = lease.holder_pid;
    if (!Number.isInteger(pid) || pid <= 1 || pid > 2147483647) check(false, 'invalid holder_pid');
    else if (!alive(pid)) check(true, `holder pid ${pid} has exited`);
    else {
      const started = startOf(pid);
      if (!lease.holder_started || !started) check(false, `cannot compare start time of holder pid ${pid}`);
      else if (started !== lease.holder_started) check(true, `holder pid ${pid} now belongs to a newer process`);
      else check(false, `holder pid ${pid} is still running`);
    }
    return { ok: !failed.length, passed, failed };
  }
  // 1. the helper this lease registered is confirmed gone
  const pid = lease.helper_pid;
  if (lease.start_pending) {
    const g = pendingGone?.(lease);
    check(!!g?.ok, g ? g.why : 'helper start outcome is unknown (start_pending)');
  }
  else if (lease.held_at != null && !lease.started_helper) check(true, 'task held without a holder process; the idle window decides');
  else if (!Number.isInteger(pid) || pid <= 1) check(false, 'lease has no helper_pid (old format or borrowed helper); cannot tell whether the helper is gone');
  else if (!alive(pid)) check(true, `registered helper pid ${pid} has exited`);
  else if (lease.helper_started && lease.start_clock === clock) {
    const started = startOf(pid);
    if (!started) check(false, `cannot read the start time of registered helper pid ${pid}`);
    else if (started !== lease.helper_started) check(true, `registered helper pid ${pid} now belongs to a newer process`);
    else check(false, `registered helper pid ${pid} is still running`);
  } else check(false, `registered helper pid ${pid} is alive and its start time cannot be compared`);
  // 2. no command lock held by that owner (this device's lock is ours)
  const dir = path.join(base, 'locks');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') check(false, `cannot read command locks: ${e.message}`); }
  const blocking = [], dead = [];
  for (const name of names) {
    if (name === udid || name.endsWith('.transition')) continue;
    const holder = readHolder(path.join(dir, name));
    if (!holder) blocking.push(`${name} (unreadable holder)`);
    else if (holder.owner !== lease.owner) continue;
    else if (lease.start_pending && pendingGone && Number.isInteger(holder.pid) && holder.pid > 1 && !alive(holder.pid)) dead.push(`${name} (${holder.command}, pid ${holder.pid} exited)`);
    else blocking.push(`${name} (${holder.command})`);
  }
  check(!blocking.length, blocking.length ? `command lock present: ${blocking.join(', ')}`
    : dead.length ? `only stale command locks of that owner, holders exited: ${dead.join(', ')}` : 'no command lock held by that owner');
  // 3 and 4. idle window
  const minutes = Math.round(idleMs / 60000 * 10) / 10;
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    check(false, 'idle window is invalid (SIMOPS_RECLAIM_IDLE_MIN must be a positive number of minutes)');
    return { ok: false, passed, failed };
  }
  let last = null, logOk = true;
  try {
    for (const line of fs.readFileSync(path.join(base, 'runs.jsonl'), 'utf8').split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      const t = Date.parse(r?.at);
      if (r?.owner === lease.owner && Number.isFinite(t) && (last === null || t > last)) last = t;
    }
  } catch (e) { if (e.code !== 'ENOENT') { logOk = false; check(false, `cannot read runs.jsonl: ${e.message}`); } }
  if (logOk) check(last === null || now - last >= idleMs,
    last === null ? 'no activity of that owner in runs.jsonl' : `last activity of that owner at ${new Date(last).toISOString()} (${now - last >= idleMs ? 'more' : 'less'} than ${minutes} min ago)`);
  const since = lease.held_at ?? lease.acquired_at, what = lease.held_at != null ? 'task held' : 'lease acquired';
  const acquired = Date.parse(since);
  if (!Number.isFinite(acquired)) check(false, 'lease acquired_at is missing or unreadable');
  else check(now - acquired >= idleMs, `${what} at ${since} (${now - acquired >= idleMs ? 'more' : 'less'} than ${minutes} min ago)`);
  return { ok: !failed.length, passed, failed };
}
