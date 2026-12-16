// serve-sim bundled inside Orca.app: used in place when nothing else is installed (12-16: the npx cache had been cleaned).
// Real processes and real ps, a fake Orca.app in a path with a space, a fake xcrun; no simulator and no real Orca.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/simops.mjs', import.meta.url));
const UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
// Behaves like serve-sim where simops looks: --detach starts itself, writes the state file, answers /health.
const FAKE = `import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import os from 'node:os'; import { spawn } from 'node:child_process';
const a = process.argv.slice(2);
if (a[0] === '--detach') { const c = spawn(process.execPath, [process.argv[1], a.at(-1)], { detached: true, stdio: 'ignore' }); c.unref(); }
else { const s = http.createServer((q, r) => r.end('{}')).listen(0, '127.0.0.1', () => {
  const d = path.join(os.tmpdir(), 'serve-sim'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'server-' + a[0] + '.json'), JSON.stringify({ device: a[0], pid: process.pid, url: 'http://127.0.0.1:' + s.address().port, wsUrl: 'ws://127.0.0.1:' + s.address().port + '/ws' })); }); setTimeout(() => process.exit(), 30000); }
`;

async function fixture(version, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'simops-orca-')));
  const app = path.join(dir, 'My Apps', 'Orca.app'), pkg = path.join(app, 'Contents/Resources/node_modules/serve-sim');
  const bin = path.join(dir, 'bin'), state = path.join(dir, 'state'), helper = path.join(dir, 'serve-sim', `server-${UDID}.json`);
  fs.mkdirSync(path.join(dir, 'home')); fs.mkdirSync(bin); fs.mkdirSync(path.dirname(helper));
  if (version !== null) {
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'serve-sim', type: 'module', version }));
    fs.writeFileSync(path.join(pkg, 'dist/serve-sim.js'), FAKE);
  }
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh\n[ "$2 $3 $4" = "list devices booted" ] && echo '{"devices":{"r":[{"udid":"${UDID}","state":"Booted"}]}}' && exit 0\nexit 1\n`, { mode: 0o755 });
  const { SIMOPS_SERVE_SIM, ...rest } = process.env;
  const env = { ...rest, HOME: path.join(dir, 'home'), PATH: `${bin}:/usr/bin:/bin`, TMPDIR: dir, TMP: dir, TEMP: dir, SIMOPS_STATE_DIR: state, SIMOPS_ORCA_APP: app };
  const run = (...args) => new Promise(res => execFile(process.execPath, [script, ...args], { env, timeout: 30000 }, (e, out, err) => res({ code: e?.code ?? 0, json: JSON.parse(out), err })));
  const lease = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'leases', `${UDID}.json`), 'utf8')); } catch { return null; } };
  try { await fn({ dir, app, env, run, lease, helper, bundled: path.join(pkg, 'dist/serve-sim.js') }); }
  finally {
    try { process.kill(JSON.parse(fs.readFileSync(helper, 'utf8')).pid); } catch { /* already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const tree = d => fs.readdirSync(d, { recursive: true, withFileTypes: true }).map(e => path.join(e.parentPath ?? e.path, e.name)).sort();

test('nothing else installed: start runs the copy inside Orca in place, records it, and stop ends it', () => fixture('0.1.47', async f => {
  const before = tree(f.app), doctor = await f.run('doctor');
  assert.deepEqual(doctor.json.serve_sim, { from: 'orca@0.1.47', path: f.bundled });
  const start = await f.run('start', '--udid', UDID, '--owner', 't');
  assert.equal(start.code, 0, JSON.stringify(start.json)); assert.equal(start.json.started_helper, true);
  assert.deepEqual([f.lease().owner, f.lease().helper_pid, f.lease().helper_command], ['t', start.json.helper_pid, f.bundled]);
  const again = await f.run('start', '--udid', UDID, '--owner', 't');
  assert.deepEqual([again.json.reused_helper, again.json.started_helper, again.json.helper_pid], [true, true, start.json.helper_pid]);
  const stop = await f.run('stop', '--udid', UDID, '--owner', 't');
  assert.match(stop.json.helper, /verified exited/); assert.equal(stop.json.lease, 'released'); assert.equal(f.lease(), null);
  assert.deepEqual(tree(f.app), before, 'nothing written into Orca.app');
}));

test('PATH and the npx cache still come first', () => fixture('0.1.47', async f => {
  const cached = path.join(f.env.HOME, '.npm/_npx/abc/node_modules/serve-sim');
  fs.mkdirSync(cached, { recursive: true }); fs.writeFileSync(path.join(cached, 'package.json'), '{"version":"0.1.40"}');
  assert.equal((await f.run('doctor')).json.serve_sim.from, 'npx-cache@0.1.40');
  fs.writeFileSync(path.join(f.dir, 'bin/serve-sim'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal((await f.run('doctor')).json.serve_sim.from, 'PATH');
}));

for (const version of ['0.1.46', '0.2.0', '1.0.0', 'nightly', null])
  test(`Orca copy ${version ?? 'absent'}: reported missing with one install command; start leaves no lease`, () => fixture(version, async f => {
    const doctor = await f.run('doctor');
    assert.equal(doctor.code, 1); assert.equal(doctor.json.serve_sim, null); assert.equal(doctor.json.ready, false);
    for (const said of [doctor.json.serve_sim_missing, (await f.run('start', '--udid', UDID, '--owner', 't')).json.error]) {
      assert.match(said, /npm install --global serve-sim@0\.1\.48/);
      if (version) assert.match(said, /not used: .*needs >=0\.1\.47 <0\.2\.0/); else assert.doesNotMatch(said, /not used/);
    }
    assert.equal(f.lease(), null, 'nothing was launched, so nothing stays claimed or pending');
  }));

test('a helper from the Orca copy is recognised however Orca runs it; naming the path as data is not enough', () => fixture('0.1.47', async f => {
  const server = http.createServer((q, r) => r.end('{}')); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address(); delete f.env.SIMOPS_SERVE_SIM;
  const link = p => { const at = path.join(f.app, p); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(process.execPath, at); return at; };
  const state = async (cmd, args) => {
    const child = spawn(cmd, args, { stdio: 'ignore', env: f.env });
    await new Promise((res, rej) => { child.on('spawn', res); child.on('error', rej); });
    await new Promise(r => setTimeout(r, 300));
    try {
      fs.writeFileSync(f.helper, JSON.stringify({ device: UDID, pid: child.pid, wsUrl: `ws://127.0.0.1:${port}/ws` }));
      return (await f.run('doctor', '--udid', UDID)).json.device.helper.state;
    } finally { child.kill('SIGKILL'); fs.rmSync(f.helper, { force: true }); }
  };
  const idle = path.join(f.dir, 'idle.mjs'); fs.writeFileSync(idle, 'setTimeout(() => {}, 30000)');
  fs.writeFileSync(f.bundled, 'setTimeout(() => {}, 30000)');
  try {
    assert.equal(await state(process.execPath, [f.bundled, UDID]), 'healthy');
    assert.equal(await state(link('Contents/MacOS/Orca'), [f.bundled, UDID]), 'healthy');
    assert.equal(await state(link('Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'), [f.bundled, UDID]), 'healthy');
    assert.equal(await state(process.execPath, [idle, f.bundled, UDID]), 'absent');
    assert.equal(await state('/usr/bin/tail', ['-f', f.bundled]), 'absent');
    assert.equal(await state(path.join(f.app, 'Contents/MacOS/Orca'), [idle, f.bundled]), 'absent');
  } finally { server.close(); }
}));
