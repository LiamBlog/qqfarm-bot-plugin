import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { deploy, readPackage, configProof, matchesProof, sha, checkOrigin, createClient } from '../tools/deploy.mjs';

const base='/api/v1/plugins/managed';
async function setup(t,mode='success'){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qqfarm-deploy-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const pkg={file:path.join(dir,'package.tar.gz'),sha256:'a'.repeat(64),version:'3.15.0',pluginId:'qqfarm-bot',platform:'linux/amd64'};
 const current={id:'instance-test',release:{plugin_id:'qqfarm-bot',version:'3.14.0'},state:'running',connected:true,process_running:true,execution:{state:'ready'},job:{phase:'complete',action:'start'}};
 const calls=[];let clock=0;
 const state=()=>({version:current.release.version,ipc_ready:true,accounts:[{self_id:10001,protocol_id:0}],config:{enabled:mode!=='changed-config'||current.release.version!=='3.15.0',panels:[{label:'A',hasToken:true}]},routing:{accounts:{},groups:{}},data_path:'/data/instance-test',sources:{accountsAt:1,accountsStale:false},tasks:mode==='active-tasks'?[{status:'retry_wait'}]:[]});
 const client={async request(method,route,body){calls.push({method,route,action:body?.action});
  if(method==='GET'&&route===base)return{status:200,json:{code:0,data:{target:pkg.platform,instances:[structuredClone(current)]}}};
  if(method==='GET'&&route.includes('/web/api/state'))return{status:200,json:state()};
  if(route.endsWith('/docker/check'))return{status:200,json:{code:0,data:{state:'ready'}}};
  if(route.endsWith('/action')){if(body.action==='stop')Object.assign(current,{state:'stopped',connected:false,process_running:false,job:{action:'stop',phase:'complete'}});else Object.assign(current,{state:'running',connected:true,process_running:true,execution:{state:'ready'},job:{action:'start',phase:'complete'}});return{status:200,json:{code:0}};}
  throw Error('Unexpected mock request');
 },async upload(route){calls.push({method:'UPLOAD',route});
  if(mode==='active-import'){current.job={action:'import',phase:'preparing'};return{status:524};}
  if(mode==='not-installed')return{status:524};
  current.release.version='3.15.0';current.execution={state:'pending_migration'};current.job={action:'import',phase:'complete'};
  if(mode==='lost-response')throw Error('lost upload response');
  return mode==='524-committed'?{status:524}:{status:200,json:{code:0}};
 }};
 const events=[];
 const options={origin:'https://framework.example.test',package:pkg.file,stateFile:path.join(dir,'state.json'),apply:true,pollMs:1,timeoutMs:5};
 const deps={client,readPackage:async()=>pkg,now:()=>clock,wait:async ms=>{clock+=Math.max(1,ms)},emit:e=>events.push(e)};
 return{dir,pkg,current,calls,options,deps,events};
}
for(const mode of ['success','524-committed','lost-response'])test('verified deployment with '+mode,async t=>{
 const x=await setup(t,mode);const result=await deploy(x.options,x.deps);assert.equal(result.version,'3.15.0');assert.equal(result.accountsPreserved,true);assert.equal(x.calls.filter(c=>c.method==='UPLOAD').length,1);assert.equal(x.current.state,'running');
 const checkpoint=JSON.parse(await fs.readFile(x.options.stateFile,'utf8'));assert.equal(checkpoint.phase,'complete');assert(!JSON.stringify(checkpoint).includes('hasToken":true'));assert(!JSON.stringify(checkpoint).includes('/data/instance-test'));assert(!JSON.stringify(checkpoint).includes('10001'));
});
test('check only never writes or stops the instance',async t=>{const x=await setup(t);const r=await deploy({...x.options,apply:false},x.deps);assert.equal(r.checkOnly,true);assert(x.calls.every(c=>c.method==='GET'));await assert.rejects(fs.stat(x.options.stateFile),{code:'ENOENT'});});
test('active tasks prevent deployment',async t=>{const x=await setup(t,'active-tasks');await assert.rejects(deploy(x.options,x.deps),/Push tasks are active/);assert(x.calls.every(c=>c.method==='GET'));});
test('timeout without installation restores the previous running version',async t=>{const x=await setup(t,'not-installed');await assert.rejects(deploy(x.options,x.deps),/timeout/);assert.equal(x.calls.filter(c=>c.method==='UPLOAD').length,1);assert.equal(x.current.release.version,'3.14.0');assert.equal(x.current.state,'running');const s=JSON.parse(await fs.readFile(x.options.stateFile,'utf8'));assert.equal(s.phase,'recovered');assert.equal(s.importResolved,true);});
test('an active server import is neither replayed nor interrupted by recovery',async t=>{const x=await setup(t,'active-import');await assert.rejects(deploy(x.options,x.deps),/timeout/);assert.equal(x.calls.filter(c=>c.method==='UPLOAD').length,1);assert.equal(x.calls.filter(c=>c.action==='start').length,0);assert.equal(JSON.parse(await fs.readFile(x.options.stateFile,'utf8')).phase,'needs-inspection');});
test('resume after installation only verifies; no second upload',async t=>{const x=await setup(t);await deploy(x.options,x.deps);const before=x.calls.length;await deploy(x.options,x.deps);assert(x.calls.slice(before).every(c=>c.method==='GET'));assert.equal(x.calls.filter(c=>c.method==='UPLOAD').length,1);});
test('resume starts an installed stopped target without reimporting',async t=>{const x=await setup(t);await deploy(x.options,x.deps);Object.assign(x.current,{state:'stopped',process_running:false,connected:false});const before=x.calls.length;await deploy(x.options,x.deps);assert.equal(x.calls.slice(before).filter(c=>c.action==='start').length,1);assert.equal(x.calls.filter(c=>c.method==='UPLOAD').length,1);});
test('a preservation mismatch cannot be reported as success',async t=>{const x=await setup(t,'changed-config');await assert.rejects(deploy(x.options,x.deps),/preserved configuration/);assert(!x.events.some(e=>e.event==='deployment_verified'));assert.equal(JSON.parse(await fs.readFile(x.options.stateFile,'utf8')).phase,'needs-inspection');});

for(const target of ['4.2.0','4.2.1'])for(const removeSupported of [false,true])test(`alert removal migration to ${target}, supported field removed=${removeSupported}`,async t=>{
 const x=await setup(t);x.pkg.version=target;
 const request=x.deps.client.request,upload=x.deps.client.upload;let installed=false;
 x.deps.client.upload=async(...args)=>{const r=await upload(...args);x.current.release.version=target;installed=true;return r;};
 x.deps.client.request=async(...args)=>{
  const r=await request(...args);
  if(args[0]==='GET'&&args[1].includes('/web/api/state')){
   if(!installed)Object.assign(r.json.config,{webhook:'https://notify.test/private',alertFails:3});
   else if(removeSupported)delete r.json.config.enabled;
  }
  return r;
 };
 if(target==='4.2.1'&&!removeSupported)assert.equal((await deploy(x.options,x.deps)).configPreserved,true);
 else await assert.rejects(deploy(x.options,x.deps),/preserved configuration/);
});
test('checkpoint lock excludes concurrent deployment',async t=>{const x=await setup(t);await fs.writeFile(x.options.stateFile+'.lock',String(process.pid));await assert.rejects(deploy(x.options,x.deps),/still active/);assert(x.calls.every(c=>c.method==='GET'));});
test('a changed package is rejected before stopping',async t=>{const x=await setup(t);let reads=0;x.deps.readPackage=async()=>({...x.pkg,sha256:++reads===1?x.pkg.sha256:'b'.repeat(64)});await assert.rejects(deploy(x.options,x.deps),/Package changed/);assert(!x.calls.some(c=>c.action==='stop'));});
test('proof permits new migration fields but preserves old values and array sizes',()=>{const value={enabled:true,panels:[{hasToken:true}],empty:{}};const proof=configProof(value);assert(matchesProof({...value,newField:2,panels:[{hasToken:true,paused:false}]},proof));assert(!matchesProof({...value,enabled:false},proof));assert(!matchesProof({...value,panels:[]},proof));assert(!matchesProof({...value,empty:null},proof));assert(!JSON.stringify(proof).includes('hasToken":true'));});
test('origin validation rejects credential-bearing and insecure URLs',()=>{assert.equal(checkOrigin('https://framework.test/'),'https://framework.test');assert.equal(checkOrigin('http://127.0.0.1:1234'),'http://127.0.0.1:1234');for(const u of ['http://framework.test','https://user:password@framework.test','https://framework.test/?token=private'])assert.throws(()=>checkOrigin(u));});

function archive(entries){const chunks=[];for(const [name,data,mode=0o644,directory=false] of entries){const h=Buffer.alloc(512);h.write(name);h.write(mode.toString(8).padStart(7,'0')+'\0',100);h.write(data.length.toString(8).padStart(11,'0')+'\0',124);h.fill(32,148,156);h[156]=directory?53:48;h.write('ustar\0',257);const sum=h.reduce((a,b)=>a+b,0);h.write(sum.toString(8).padStart(6,'0')+'\0 ',148);chunks.push(h,data,Buffer.alloc((512-data.length%512)%512));}return gzipSync(Buffer.concat([...chunks,Buffer.alloc(1024)]));}
async function fixture(t,mutate=entries=>entries){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qqfarm-package-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const elf=Buffer.alloc(128);Buffer.from([127,69,76,70,2,1]).copy(elf);elf.writeUInt16LE(62,18);elf.writeBigUInt64LE(64n,32);elf.writeUInt16LE(56,54);elf.writeUInt16LE(1,56);const manifest=Buffer.from(JSON.stringify({schema:3,plugin_id:'qqfarm-bot',version:'3.15.0',runtime:{entry:'bin/qqfarm-bot',transport:'native-ipc-v1'}}));const bytes=archive(mutate([['mengka-plugin.json',manifest],['bin',Buffer.alloc(0),0o755,true],['bin/qqfarm-bot',elf,0o755]]));const file=path.join(dir,'package.tar.gz');await fs.writeFile(file,bytes);await fs.writeFile(file+'.sha256',sha(bytes)+'  package.tar.gz\n');return file;}
test('package validation verifies checksums and executable architecture',async t=>{const file=await fixture(t);const info=await readPackage(file);assert.equal(info.platform,'linux/amd64');assert.equal(info.version,'3.15.0');await fs.appendFile(file,'corruption');await assert.rejects(readPackage(file),/checksum/);});
test('package validation rejects traversal and non-executable entry',async t=>{const traversal=await fixture(t,e=>[...e,['../escape',Buffer.from('x')]]);await assert.rejects(readPackage(traversal),/Unsafe/);const mode=await fixture(t,e=>e.map(v=>v[0]==='bin/qqfarm-bot'?[v[0],v[1],0o644]:v));await assert.rejects(readPackage(mode),/executable/);});
test('HTTP transport sends auth only to the selected origin and builds the trusted import form',async t=>{
 const file=await fixture(t);const requests=[];const server=http.createServer((req,res)=>{const chunks=[];req.on('data',d=>chunks.push(d));req.on('end',()=>{requests.push({url:req.url,cookie:req.headers.cookie,body:Buffer.concat(chunks).toString('latin1')});res.writeHead(200,{'Content-Type':'application/json'});res.end('{"code":0}');});});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));const client=createClient({origin:'http://127.0.0.1:'+server.address().port,cookie:'test_cookie=not-a-real-secret',timeoutMs:2000});assert.equal((await client.request('POST',base+'/x/action',{action:'stop'})).status,200);assert.equal((await client.upload(base+'/import',file)).status,200);assert.equal(requests[0].cookie,'test_cookie=not-a-real-secret');assert.equal(JSON.parse(requests[0].body).action,'stop');assert(requests[1].body.includes('name="trusted_source_ack"'));assert(requests[1].body.includes('name="package"'));await assert.rejects(client.request('GET','/outside-scope'),/outside/);
});

test('resume after a crash before import recovers and then upgrades once',async t=>{const x=await setup(t);await deploy(x.options,x.deps);const saved=JSON.parse(await fs.readFile(x.options.stateFile,'utf8'));saved.phase='stop-intent';saved.importAttempted=false;saved.importResolved=false;delete saved.verified;await fs.writeFile(x.options.stateFile,JSON.stringify(saved));Object.assign(x.current,{state:'stopped',connected:false,process_running:false});x.current.release.version='3.14.0';x.current.job={action:'stop',phase:'complete'};const before=x.calls.length;await deploy(x.options,x.deps);const actions=x.calls.slice(before);assert.equal(actions.filter(c=>c.method==='UPLOAD').length,1);assert.equal(x.current.release.version,'3.15.0');assert.equal(x.current.state,'running');});
test('an unresolved old-version checkpoint is reconciled without uploading',async t=>{const x=await setup(t);await deploy(x.options,x.deps);const saved=JSON.parse(await fs.readFile(x.options.stateFile,'utf8'));saved.phase='import-intent';saved.importAttempted=true;saved.importResolved=false;delete saved.verified;await fs.writeFile(x.options.stateFile,JSON.stringify(saved));x.current.release.version='3.14.0';const before=x.calls.length;await assert.rejects(deploy(x.options,x.deps),/reconciled/);assert.equal(x.calls.slice(before).filter(c=>c.method==='UPLOAD').length,0);assert.equal(JSON.parse(await fs.readFile(x.options.stateFile,'utf8')).importResolved,true);});

test('Windows packages do not invoke Docker checks',async t=>{const x=await setup(t);x.pkg.platform='windows/amd64';await deploy(x.options,x.deps);assert(!x.calls.some(c=>c.route.endsWith('/docker/check')));});
