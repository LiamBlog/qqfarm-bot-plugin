import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const digest = v => sha(JSON.stringify(stable(v)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const managed = '/api/v1/plugins/managed';
const ready = i => i.state === 'running' && i.connected && i.process_running && i.execution?.state === 'ready';
const stopped = i => i.state === 'stopped' && !i.process_running && i.job?.phase === 'complete';
const active = s => (s.tasks || []).some(t => ['queued', 'running', 'retry_wait'].includes(t.status));

export function checkOrigin(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Use an origin without credentials, path, query or fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw Error('HTTPS is required outside localhost');
  return url.origin;
}

export async function readPackage(filename, checksum = filename + '.sha256') {
  const file = path.resolve(filename), bytes = await fs.readFile(file);
  const sidecar = (await fs.readFile(checksum, 'utf8')).trim().split(/\s+/);
  if (!/^[a-f\d]{64}$/i.test(sidecar[0] || '') || sidecar.length !== 2 || sidecar[1] !== path.basename(file) || sidecar[0].toLowerCase() !== sha(bytes)) throw Error('Package checksum or sidecar filename does not match');
  const tar = gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }), files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const text = (a, b) => header.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    let name = text(0, 100); const prefix = text(345, 500); if (prefix) name = prefix + '/' + name;
    name = name.replace(/^\.\//, '').replace(/\/$/, '');
    const size = parseInt(text(124, 136).trim() || '0', 8), mode = parseInt(text(100, 108).trim() || '0', 8);
    const expected = parseInt(text(148, 156).trim() || '0', 8);
    const actual = header.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0);
    const type = header[156];
    if (expected !== actual || !Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length || !name || /[\\]/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..') || files.has(name) || ![0, 48, 53].includes(type)) throw Error('Unsafe or malformed package archive');
    files.set(name, { data: tar.subarray(offset + 512, offset + 512 + size), mode, directory: type === 53 });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const manifest = JSON.parse(files.get('mengka-plugin.json')?.data?.toString('utf8') || 'null');
  const entry = manifest?.runtime?.entry, binary = files.get(entry);
  const notices = files.get('THIRD-PARTY-NOTICES.txt');
  const allowedFileCount = notices && !notices.directory ? 4 : 3;
  if (manifest?.schema !== 3 || manifest.plugin_id !== 'qqfarm-bot' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(manifest.version || '') || manifest.runtime?.transport !== 'native-ipc-v1' || files.get('mengka-plugin.json')?.directory || !binary || binary.directory || !(binary.mode & 0o111) || files.size !== allowedFileCount || !files.get('bin')?.directory) throw Error('Invalid plugin manifest or executable entry');
  let platform;
  const data = binary.data;
  if (entry === 'bin/qqfarm-bot' && data.length >= 64 && data.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 2, 1]))) {
    const machine = data.readUInt16LE(18); platform = machine === 62 ? 'linux/amd64' : machine === 183 ? 'linux/arm64' : null;
    const offset = Number(data.readBigUInt64LE(32)), size = data.readUInt16LE(54), count = data.readUInt16LE(56);
    if (!size || offset + size * count > data.length) throw Error('Malformed ELF program headers');
    for (let i = 0; i < count; i++) if (data.readUInt32LE(offset + i * size) === 3) throw Error('Linux executable must be statically linked');
  } else if (entry === 'bin/qqfarm-bot.exe' && data.length >= 64 && data.subarray(0, 2).toString() === 'MZ') {
    const pe = data.readUInt32LE(60);
    if (pe + 6 <= data.length && data.subarray(pe, pe + 4).equals(Buffer.from([80, 69, 0, 0])) && data.readUInt16LE(pe + 4) === 0x8664) platform = 'windows/amd64';
  }
  if (!platform) throw Error('Unsupported executable architecture');
  return { file, filename: path.basename(file), sha256: sha(bytes), bytes: bytes.length, version: manifest.version, pluginId: manifest.plugin_id, platform };
}

export function configProof(value, location = []) {
  if (Array.isArray(value)) return [{ path: location, arrayLength: value.length }, ...value.flatMap((v, i) => configProof(v, [...location, i]))];
  if (value && typeof value === 'object') return [{path:location,object:true},...Object.keys(value).sort().flatMap(k => configProof(value[k], [...location, k]))];
  return [{ path: location, hash: digest(value) }];
}
export function matchesProof(value, proof) {
  return proof.every(p => {
    let current = value;
    for (const key of p.path) { if (current == null || !(key in Object(current))) return false; current = current[key]; }
    return 'arrayLength' in p ? Array.isArray(current) && current.length === p.arrayLength : p.object ? current !== null && typeof current === 'object' && !Array.isArray(current) : digest(current) === p.hash;
  });
}
const accountHash = s => digest((s.accounts || []).map(a => `${a.self_id}:${a.protocol_id}`).sort());
const baseline = (s, targetVersion) => {
  const config = { ...s.config };
  const [major, minor, patch] = targetVersion.split(/[.-]/).slice(0, 3).map(Number);
  // 4.2.1 retires only these two top-level fields; preserve all other settings.
  if (major > 4 || (major === 4 && (minor > 2 || (minor === 2 && patch >= 1)))) {
    delete config.webhook;
    delete config.alertFails;
  }
  return { config: configProof(config), accounts: accountHash(s), routing: digest(s.routing), dataPath: digest(s.data_path) };
};

// Authenticated headers are passed through stdin for curl, never argv or files.
export function createClient({ origin, cookie, proxy, timeoutMs = 180000 }) {
  if (!cookie || /[\r\n]/.test(cookie)) throw Error('Set MENGKA_DEPLOY_COOKIE to a valid framework cookie');
  origin = checkOrigin(origin);
  if (proxy) { const p = new URL(proxy); if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(p.protocol) || p.username || p.password) throw Error('Use a proxy URL without embedded credentials'); }
  const headers = { cookie, origin, referer: origin + '/', accept: 'application/json', 'x-mknt-web-request': '1' };
  const decode = (status, raw) => { let json; try { json = JSON.parse(raw); } catch {} return { status, json, text: raw }; };
  async function request(method, route, body, upload) {
    if (!route.startsWith(managed) || /[\r\n]/.test(route)) throw Error('Request outside the managed plugin API');
    if (proxy) return new Promise((resolve, reject) => {
      const args = ['--proxy', proxy, '--http1.1', '--silent', '--show-error', '--connect-timeout', '15', '--max-time', String(Math.ceil(timeoutMs / 1000)), '--request', method, '--write-out', '\n%{http_code}', '--config', '-'];
      const config = [['url', origin + route], ...Object.entries(headers).map(([k, v]) => ['header', k + ': ' + v]), ['header', 'Expect:']];
      if (upload) args.push('--form', 'trusted_source_ack=true', '--form', 'package=@' + upload + ';type=application/gzip');
      else if (body !== undefined) { config.push(['header', 'content-type: application/json'], ['data', JSON.stringify(body)]); }
      const child = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', length = 0;
      child.stdout.on('data', d => { length += d.length; if (length > 16 * 1024 * 1024) { child.kill(); return; } output += d; });
      child.stderr.resume(); child.on('error', () => reject(Error('Proxy transport unavailable')));
      child.on('close', code => { if (code !== 0) return reject(Error('Request interrupted; inspect server state before retrying')); const split = output.lastIndexOf('\n'); resolve(decode(Number(output.slice(split + 1)), output.slice(0, split))); });
      child.stdin.on('error', () => {}); child.stdin.end(config.map(([k, v]) => k + ' = ' + JSON.stringify(v)).join('\n') + '\n');
    });
    let payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const outgoing = { ...headers };
    if (upload) {
      const boundary = '----qqfarm-' + crypto.randomBytes(12).toString('hex');
      const name = path.basename(upload).replace(/["\r\n]/g, '_');
      payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="trusted_source_ack"\r\n\r\ntrue\r\n--${boundary}\r\nContent-Disposition: form-data; name="package"; filename="${name}"\r\nContent-Type: application/gzip\r\n\r\n`), await fs.readFile(upload), Buffer.from(`\r\n--${boundary}--\r\n`)]);
      outgoing['content-type'] = 'multipart/form-data; boundary=' + boundary;
    } else if (payload) outgoing['content-type'] = 'application/json';
    if (payload) outgoing['content-length'] = String(payload.length);
    return new Promise((resolve, reject) => {
      let session, stream, timer, settled = false, chunks = [], size = 0;
      const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); stream?.destroy(); session?.destroy(); error ? reject(error) : resolve(result); };
      const failed = () => finish(Error('Request interrupted; inspect server state before retrying'));
      const data = d => { size += d.length; if (size > 16 * 1024 * 1024) return failed(); chunks.push(d); };
      timer = setTimeout(failed, timeoutMs);
      if (origin.startsWith('https:')) {
        session = http2.connect(origin); session.on('error', failed);
        stream = session.request({ ':method': method, ':path': route, ...outgoing });
        let status; stream.on('response', h => { status = h[':status']; });
        stream.on('data', data); stream.on('end', () => finish(null, decode(status, Buffer.concat(chunks).toString('utf8')))); stream.on('error', failed); stream.end(payload);
      } else {
        stream = http.request(origin + route, { method, headers: outgoing }, response => { response.on('data', data); response.on('error', failed); response.on('end', () => finish(null, decode(response.statusCode, Buffer.concat(chunks).toString('utf8')))); });
        stream.on('error', failed); stream.end(payload);
      }
    });
  }
  return { request: (method, route, body) => request(method, route, body), upload: (route, filename) => request('POST', route, undefined, filename) };
}

export async function deploy(options, dependencies = {}) {
  const origin = checkOrigin(options.origin), pkg = await (dependencies.readPackage || readPackage)(options.package, options.checksum);
  const client = dependencies.client || createClient({ ...options, origin, cookie: options.cookie || process.env.MENGKA_DEPLOY_COOKIE });
  const emit = dependencies.emit || (event => console.log(JSON.stringify(event)));
  const wait = dependencies.wait || sleep, now = dependencies.now || Date.now;
  const pollMs = options.pollMs ?? 2000, limit = options.timeoutMs ?? 180000;
  let id = options.instance, checkpoint, lock, lockPath, mayHaveStopped = false;
  const checkpointPath = path.resolve(options.stateFile || pkg.file + '.deploy-state.json');
  async function read(route) { let last; for (let n = 0; n < 3; n++) { try { const r = await client.request('GET', route); if (r.status !== 200) throw Error('Read request failed (HTTP ' + r.status + ')'); return r.json; } catch (e) { last = e; if (n < 2) await wait(pollMs); } } throw last; }
  async function instance() {
    const list = await read(managed);
    if (list?.code !== 0 || list.data?.target !== pkg.platform || !Array.isArray(list.data.instances)) throw Error('Framework platform or instance list does not match the package');
    const items = list.data.instances.filter(i => i.release?.plugin_id === pkg.pluginId && (!id || i.id === id));
    if (items.length !== 1 || !/^[\w.-]+$/.test(items[0].id)) throw Error('Select exactly one matching instance with --instance');
    id = items[0].id; return items[0];
  }
  async function state() {
    const end = now() + Math.min(limit, 30000);
    do { const s = await read(`${managed}/${id}/web/api/state?h=2`); if (!s?.config || typeof s.config !== 'object' || Array.isArray(s.config) || !Array.isArray(s.accounts) || !s.routing || !s.data_path) throw Error('Plugin state is incomplete'); if (s.sources?.accountsAt && !s.sources?.accountsStale) return s; await wait(pollMs); } while (now() < end);
    throw Error('Account snapshot is stale; deployment has not been verified');
  }
  async function save(phase) {
    checkpoint.phase = phase; checkpoint.updatedAt = new Date().toISOString();
    const temp = checkpointPath + '.' + process.pid + '.tmp';
    await fs.writeFile(temp, JSON.stringify(checkpoint, null, 2) + '\n', { mode: 0o600 }); await fs.rename(temp, checkpointPath);
  }
  async function until(predicate, timeout = limit) { const end = now() + timeout; do { const i = await instance(); if (predicate(i)) return i; if(i.state==='error'||['failed','interrupted'].includes(i.job?.phase))throw Error('Framework job failed; inspect the framework before retrying'); await wait(pollMs); } while (now() < end); throw Error('Server state did not reach the required condition before timeout'); }
  async function action(value) {
    try { const r = await client.request('POST', `${managed}/${id}/action`, { action: value }); if (r.status !== 200 || r.json?.code !== 0) emit({ event: value + '_response_uncertain', httpStatus: r.status }); }
    catch { emit({ event: value + '_response_uncertain' }); }
  }
  async function verify(i) {
    if (!ready(i) || i.release.version !== pkg.version) throw Error('Target version is not ready');
    const s = await state(), proof = checkpoint.baseline;
    if (s.version !== pkg.version || !s.ipc_ready || !matchesProof(s.config, proof.config) || accountHash(s) !== proof.accounts || digest(s.routing) !== proof.routing || digest(s.data_path) !== proof.dataPath) throw Error('Version, IPC or preserved configuration verification failed');
    checkpoint.verified = { version: pkg.version, accounts: s.accounts.length, panels: s.config.panels.length, configPreserved: true, routingPreserved: true, dataPathPreserved: true, accountsPreserved: true, ipcReady: true };
    await save('complete'); emit({ event: 'deployment_verified', ...checkpoint.verified }); return checkpoint.verified;
  }
  try {
    let i = await instance();
    if (!options.apply) { const s = ready(i) ? await state() : null; const result = { checkOnly: true, instance: id, currentVersion: i.release.version, targetVersion: pkg.version, platform: pkg.platform, state: i.state, packageSha256: pkg.sha256, activeTasks: s ? active(s) : null }; emit(result); return result; }
    lockPath = checkpointPath + '.lock';
    for (let n = 0; n < 2; n++) {
      try { lock = await fs.open(lockPath, 'wx', 0o600); await lock.writeFile(String(process.pid)); break; }
      catch (e) { if (e.code !== 'EEXIST' || n) throw Error('Another deployment holds the checkpoint lock'); const pid = Number(await fs.readFile(lockPath, 'utf8')); if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid deployment lock; inspect it manually'); try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') { await fs.unlink(lockPath); continue; } } throw Error('Another deployment is still active'); }
    }
    try { checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw Error('Cannot read deployment checkpoint'); }
    if (checkpoint && (checkpoint.origin !== origin || checkpoint.instance !== id || checkpoint.packageSha256 !== pkg.sha256 || checkpoint.targetVersion !== pkg.version)) throw Error('Checkpoint belongs to another origin, instance or package');
    if (checkpoint && i.release.version === pkg.version) { if (stopped(i)) { mayHaveStopped = true; await action('start'); i = await until(ready); } else if (!ready(i)) i = await until(ready); return await verify(i); }
    if(checkpoint && !checkpoint.importAttempted && stopped(i) && i.release.version===checkpoint.previousVersion){
      mayHaveStopped=true; await action('start'); i=await until(ready); await save('recovered-before-import');
    }
    if (checkpoint?.importAttempted && !checkpoint.importResolved) {
      if (i.release.version === checkpoint.previousVersion && (stopped(i)||ready(i)) && i.job?.phase==='complete') {
        if(stopped(i)){await action('start');await until(ready)}
        checkpoint.importResolved = true; await save('recovered');
        throw Error('Previous import reconciled to the original running version; rerun --apply to attempt a new upload');
      }
      throw Error('Previous import is unresolved; inspect the checkpoint and instance before another upload');
    }
    if (!ready(i) || i.job?.phase !== 'complete') throw Error('Instance must be ready before an upgrade');
    if (!checkpoint && i.release.version === pkg.version) throw Error('Target is already installed; the original data baseline is unavailable for this checkpoint');
    let s = await state();
    if (active(s)) throw Error('Push tasks are active; retry after they finish');
    checkpoint = { schema: 1, origin, instance: id, previousVersion: i.release.version, targetVersion: pkg.version, packageSha256: pkg.sha256, baseline: baseline(s, pkg.version), importAttempted: false, importResolved: false };
    await save('preflight');
    if(pkg.platform.startsWith('linux/')){
      const probe = await client.request('POST', managed + '/docker/check', {});
      if (probe.status !== 200 || probe.json?.code !== 0 || probe.json.data?.state !== 'ready') throw Error('Framework runtime check failed');
    }
    const rechecked=await (dependencies.readPackage || readPackage)(options.package, options.checksum);
    if(rechecked.sha256!==pkg.sha256)throw Error('Package changed during preflight');
    s = await state();
    if (active(s) || !matchesProof(s.config, checkpoint.baseline.config) || digest(s.routing) !== checkpoint.baseline.routing || accountHash(s)!==checkpoint.baseline.accounts || digest(s.data_path)!==checkpoint.baseline.dataPath) throw Error('Configuration or task state changed during preflight');
    mayHaveStopped = true; await save('stop-intent'); await action('stop'); i = await until(stopped);
    if (i.release.version !== checkpoint.previousVersion) throw Error('Installed version changed while stopping');
    checkpoint.importAttempted = true; await save('import-intent');
    try { const response = await client.upload(managed + '/import', pkg.file); checkpoint.importStatus = response.status; emit({ event: 'import_response', httpStatus: response.status, acknowledged: response.status === 200 && response.json?.code === 0 }); } catch { checkpoint.importStatus = 0; emit({ event: 'import_response_uncertain' }); }
    await save('import-check');
    i = await until(v => v.release.version === pkg.version, Math.min(limit, 120000));
    checkpoint.importResolved = true; await save('start-intent');
    if (stopped(i)) await action('start');
    i = await until(ready); return await verify(i);
  } catch (error) {
    if (checkpoint && mayHaveStopped) {
      try {
        let i = await instance();
        if (stopped(i) && i.release.version === checkpoint.previousVersion) { await action('start'); i = await until(ready); checkpoint.importResolved = true; checkpoint.recoveredVersion = i.release.version; await save('recovered'); emit({ event: 'previous_version_restored', version: i.release.version }); }
        else await save('needs-inspection');
      } catch { emit({ event: 'recovery_not_confirmed' }); }
    }
    throw error;
  } finally { if (lock) { await lock.close(); await fs.unlink(lockPath).catch(() => {}); } }
}

async function main() {
  const { values } = parseArgs({ options: { origin: { type: 'string' }, package: { type: 'string' }, checksum: { type: 'string' }, instance: { type: 'string' }, 'state-file': { type: 'string' }, proxy: { type: 'string' }, apply: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } } });
  if (values.help) { console.log('Usage: node tools/deploy.mjs --origin https://YOUR_FRAMEWORK --package FILE.tar.gz [--checksum FILE.sha256] [--instance ID] [--proxy URL] [--state-file FILE] [--apply]\nReads MENGKA_DEPLOY_COOKIE from the environment. Without --apply, checks only.'); return; }
  if (!values.origin || !values.package) throw Error('--origin and --package are required; use --help');
  await deploy({ ...values, stateFile: values['state-file'] });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
