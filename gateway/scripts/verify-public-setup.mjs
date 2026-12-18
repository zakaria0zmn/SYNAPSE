// Isolated reader-install check. Run under Bun: bun run scripts/verify-public-setup.mjs
// No external requests, tunnels, real Site identities, or existing gateway configs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as localRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorkerSource } from '../site-owner/build.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = await mkdtemp(join(tmpdir(), 'synapse-reader-'));
const config = join(fixture, 'gateway.json');
const command = ['run', join(root, 'src', 'cli.ts')];
const fixtureEnv = { ...process.env, BRIDGE_CONFIG: join(fixture, 'unused.json') };
const flags = ['--config', config, '--config-only'];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let server, closed, grant, port;
let calls = 0;
const originalFetch = globalThis.fetch;
let phase = 'initialize';

async function cli(args, label) {
  const p = spawn(process.execPath, [...command, ...args], { cwd: fixture, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.setEncoding('utf8').on('data', s => { if (out.length < 32768) out += s; });
  p.stderr.resume(); // Never echo generated credentials or configuration.
  const timeout = setTimeout(() => p.kill(), 10000);
  try { assert.equal((await once(p,'exit'))[0], 0, label); return out; }
  finally { clearTimeout(timeout); }
}

async function bind() {
  server = spawn(process.execPath, [...command, 'serve', ...flags, '--port', '0'], {
    cwd: fixture, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  closed = new Promise((res, rej) => { server.once('error', rej); server.once('exit', code => res(code)); });
  server.stderr.resume();
  let seen = '';
  server.stdout.setEncoding('utf8').on('data', piece => {
    seen = (seen + piece).slice(-8192);
    const match = seen.match(/listening\s+http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) port = Number(match[1]);
  });
  for (let i=0; i<100 && !port && server.exitCode === null; i++) await delay(100);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'disposable loopback listener');
}

// The adapter insists on HTTPS in deployment. In this check only, intercept its
// *single predetermined test destination* and pass the same method, headers,
// path and body to the real disposable gateway on loopback. No proxy/redirect.
function fixtureTransport(url, init) {
  const target = new URL(url);
  if (target.href !== 'https://gateway.invalid/api/v1/tools/fs_stat' || init.method !== 'POST'
    || init.redirect !== 'manual' || init.headers.Authorization !== 'Bearer ' + grant.token) {
    throw Error('unexpected fixture transport');
  }
  calls++;
  return new Promise((resolve,reject) => {
    const req = localRequest({ hostname: '127.0.0.1', port, path: target.pathname, method: init.method,
      headers: init.headers, agent: false, signal: init.signal }, res => {
      const pieces=[]; let bytes=0;
      res.on('data', part => {
        bytes += part.length;
        if (bytes>65536) { req.destroy(); reject(Error('oversize fixture response')); return; }
        pieces.push(part);
      });
      res.once('error',reject);
      res.once('end', () => resolve(new Response(Buffer.concat(pieces), {status:res.statusCode,headers:{'content-type':'application/json'}})));
    });
    req.once('error',reject); req.end(init.body);
  });
}

async function stop() {
  if (!server) return;
  await writeFile(config + '.owner-stopped', 'disposable test complete\n', {mode:0o600});
  for (let i=0; i<50 && server.exitCode===null && !server.signalCode; i++) await delay(100);
  if (server.exitCode===null && !server.signalCode) server.kill();
  const t = setTimeout(() => { if(server.exitCode===null && !server.signalCode) server.kill('SIGKILL'); },2000);
  try { assert.equal(await closed,0,'gateway did not shut down normally'); }
  finally {clearTimeout(t);}
}

async function check() {
  assert.ok(process.versions.bun, 'run with Bun');
  await cli(['init','--config',config,'--profile','workspace'],'fresh workspace init');
  const settings=JSON.parse(await readFile(config,'utf8'));
  assert.equal(settings.lab,false); assert.equal(settings.accessProfile,'workspace');
  assert.equal(settings.host,'127.0.0.1'); assert.equal(settings.workspaces.scratch.allowExec,false);
  assert.equal(settings.workspaces.scratch.readOnly,true);
  const bytes=Buffer.from('SYNAPSE reader-installed fixture.\n');
  await writeFile(join(settings.workspaces.scratch.path,'check.txt'),bytes,{mode:0o600,flag:'wx'});
  phase='private disposable grant';
  grant=JSON.parse(await cli(['token','mint',...flags,'--label','reader-check','--scopes','bridge.read','--days','1'],'mint'));
  assert.deepEqual(grant.scopes,['bridge.read']); assert.equal(grant.expires_in_days,1);
  if (!grant.id || !grant.token) throw Error('grant missing');
  phase='start gateway'; await bind();
  phase='assemble Site';
  const code=makeWorkerSource();
  const {default:worker}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  globalThis.fetch=fixtureTransport;
  const signed='reader@example.invalid', other='other@example.invalid';
  const env={OWNER_EMAIL:signed,BRIDGE_URL:'https://gateway.invalid',BRIDGE_TOKEN:grant.token};
  async function rpc(method,params,identity,enabled=false) {
    const request = new Request('https://site.invalid/mcp',{ method:'POST',headers:{
      'content-type':'application/json','MCP-Protocol-Version':'2025-06-18',
      ...(identity ? {'oai-authenticated-user-email':identity} : {}),
    },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const res=await worker.fetch(request,{...env,BRIDGE_ENABLED:String(enabled)});
    assert.equal(res.status,200);
    return (await res.json()).result;
  }
  const probe={name:'fs_stat',arguments:{workspace:'scratch',path:'check.txt'}};
  phase='metadata/permission fences';
  const catalog=await rpc('tools/list',{},undefined,false);
  assert.equal(catalog.tools.length,78); assert.equal(calls,0);
  for(const [identity,enabled,category] of [[undefined,true,'authentication_failed'],[other,true,'permission_denied'],[signed,false,'bridge_offline']]) {
    const outcome=await rpc('tools/call',probe,identity,enabled);
    assert.equal(outcome.structuredContent.error.category, category);
    assert.equal(calls,0);
  }
  phase='authenticated metadata-only call';
  const ok=await rpc('tools/call',probe,signed,true);
  assert.ok(!ok.isError);assert.equal(ok.structuredContent.size_bytes,bytes.length);assert.equal(ok.structuredContent.type,'file');
  assert.equal(calls,1);
  phase='revocation';
  await cli(['token','revoke',grant.id,...flags],'revoke');
  const no=await rpc('tools/call',probe,signed,true);
  assert.equal(no.isError,true); assert.equal(no.structuredContent.error.category,'authentication_failed');
  assert.equal(calls,2);
}
let failure;
try {await check();} catch (e) { failure=phase+' ('+(e?.code==='ERR_ASSERTION'?'assertion':'runtime')+')'; }
finally {
  globalThis.fetch=originalFetch;
  try {await stop();} catch {failure = failure || 'gateway shutdown';}
  grant=undefined;
  try {await rm(fixture,{recursive:true,force:true,maxRetries:5,retryDelay:200});} catch {failure=failure||'fixture cleanup';}
}
if (failure) {console.error('FAIL public setup: '+failure);process.exitCode=1;}
else {console.log('PASS: disposable workspace, real scoped grant, 78 adapter descriptors, missing/wrong identity and disabled bridge rejected, authenticated fs_stat, revocation, shutdown and cleanup. Site identity and HTTPS routing were simulated locally.');}
