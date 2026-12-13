// App accessibility switch inside the Simulator.
//
// Apps in the iOS Simulator publish their accessibility tree only while the
// simulator-wide "application accessibility" switch is on (SpringBoard always
// does). XCUITest turns it on for a test run and turns it back off when the run
// ends cleanly, so after a normal UI test every app answers serve-sim with an
// empty, frameless root and simops reports "no valid screen frame". Turning it
// on through libAccessibility's own setter also tells running apps, so the app
// in front keeps its state and is readable right away (S1-49).
//
// The setter only runs inside the simulator, so a tiny helper is compiled once
// with the iOS Simulator SDK (Xcode is already required) and cached in the state
// dir, then started with `simctl spawn`. Nothing is downloaded.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SOURCE = `#include <dlfcn.h>
#include <stdio.h>
int main(void) {
  void *h = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW);
  int (*get)(void) = h ? (int (*)(void))dlsym(h, "_AXSApplicationAccessibilityEnabled") : 0;
  void (*set)(int) = h ? (void (*)(int))dlsym(h, "_AXSApplicationAccessibilitySetEnabled") : 0;
  if (!get || !set) { printf("missing\\n"); return 3; }
  int was = get();
  set(1);
  printf("was=%d now=%d\\n", was, get());
  return 0;
}
`;

const tail = s => String(s ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 300);

/** Compile the helper once per source version; returns its path. */
export function helperBinary(dir, { run = spawnSync, arch = process.arch } = {}) {
  const sum = crypto.createHash('sha256').update(SOURCE).digest('hex').slice(0, 12);
  const bin = path.join(dir, 'appax', `appax-${sum}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
  const src = `${bin}.c`, tmp = `${bin}.tmp`;
  fs.writeFileSync(src, SOURCE, { mode: 0o600 });
  const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], { encoding: 'utf8', timeout: 20000 });
  if (sdk.status !== 0) throw new Error(`no iOS Simulator SDK: ${tail(sdk.stderr)}`);
  const cpu = arch === 'x64' ? 'x86_64' : 'arm64';
  const cc = run('xcrun', ['--sdk', 'iphonesimulator', 'clang', '-target', `${cpu}-apple-ios15.0-simulator`,
    '-isysroot', sdk.stdout.trim(), '-o', tmp, src], { encoding: 'utf8', timeout: 60000 });
  if (cc.status !== 0) throw new Error(`cannot build the accessibility helper: ${tail(cc.stderr)}`);
  fs.renameSync(tmp, bin);
  return bin;
}

/**
 * Make sure app accessibility is on in this simulator.
 * Returns { state: 'on', was: true|false } or { state: 'failed', error }; never throws.
 */
export function appAxOn(udid, dir, { run = spawnSync, arch } = {}) {
  try {
    const bin = helperBinary(dir, { run, arch });
    const r = run('xcrun', ['simctl', 'spawn', udid, bin], { encoding: 'utf8', timeout: 15000 });
    const m = /was=(\d) now=(\d)/.exec(r.stdout ?? '');
    if (r.status !== 0 || !m) return { state: 'failed', error: tail(r.stdout) || tail(r.stderr) || `exit ${r.status}` };
    if (m[2] !== '1') return { state: 'failed', error: 'switch stayed off' };
    return { state: 'on', was: m[1] === '1' };
  } catch (e) { return { state: 'failed', error: e.message }; }
}

/**
 * Wrap one AX read: the first time a read has no valid screen frame, turn app
 * accessibility on, then read again until the screen is valid or waitMs passes
 * (serve-sim polls the tree every 0.5–2 s, so the next read can still be the old
 * one). Later invalid reads go through unchanged (cold start is handled by the
 * engine's own wait).
 */
export function withAppAx(read, valid, turnOn, { waitMs = 5000, stepMs = 250, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  let tried = null;
  const wrapped = async () => {
    let raw = await read();
    if (tried || valid(raw)) return raw;
    tried = turnOn();
    if (tried?.state !== 'on') return raw;
    const end = now() + waitMs;
    do { await sleep(stepMs); raw = await read(); } while (!valid(raw) && now() < end);
    return raw;
  };
  wrapped.tried = () => tried;
  return wrapped;
}
