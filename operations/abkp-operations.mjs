#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP_COMMIT = '4511358f7897b33f1d4aed634a9b50162b18b954';
const LOG_DIR = resolve(ROOT, '.data/operations');
const CONFIG_FILE = resolve(LOG_DIR, 'config.json');
let RUNTIME_CONFIG = {};
try { RUNTIME_CONFIG = JSON.parse(readFileSync(CONFIG_FILE,'utf8')); } catch { /* validated before any cloud operation */ }
let INVOCATION_STARTED_AT = null;
let INVOCATION = { changed: null, deploymentAttempted: false, deployed: false };
const REGION = RUNTIME_CONFIG.region;
const ACCOUNT = RUNTIME_CONFIG.accountId;
const REPO = RUNTIME_CONFIG.ecrRepository;
const CLUSTER = RUNTIME_CONFIG.ecsCluster;
const SERVICE = RUNTIME_CONFIG.ecsService;
const PROFILE = RUNTIME_CONFIG.awsProfile;
const PRODUCTION_URL = RUNTIME_CONFIG.productionUrl;
const DATA = resolve(RUNTIME_CONFIG.ledgerDataDir || `${ROOT}/resources/ledgers/v2`);
const MAP = resolve(RUNTIME_CONFIG.mappingFile || `${DATA}/metadata/project-mapping.json`);
const IMAGE_RE = /^sha256:[a-f0-9]{64}$/;

function assertRuntimeConfig() {
  if (!/^\d{12}$/.test(ACCOUNT||'') || !/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(REGION||'') || !/^[A-Za-z0-9._-]{1,256}$/.test(REPO||'') || !/^[A-Za-z0-9._-]{1,255}$/.test(CLUSTER||'') || !/^[A-Za-z0-9._-]{1,255}$/.test(SERVICE||'') || !/^[A-Za-z0-9._-]{1,128}$/.test(PROFILE||'') || !/^https:\/\//.test(PRODUCTION_URL||'')) {
    throw new Error('Local operations configuration is missing or invalid.');
  }
}

function safeFailure(cmd, operation, stderr, code) {
  const text=String(stderr||'');
  if(cmd==='aws'&&/expiredtoken|expired credentials|security token.+expired|token.+expired|expired/i.test(text)) return {name:'credentials-expired',message:'The existing cloud credential session has expired; refresh it through the approved sign-in flow.'};
  if(/unable to locate credentials|no credentials/i.test(text)) return {name:'credentials-unavailable',message:'The existing credential provider is unavailable.'};
  if(/accessdenied|not authorized|unauthorized/i.test(text)) return {name:'permission-denied',message:`${cmd} ${operation||''} was denied by the existing permission boundary.`.trim()};
  if(/operation not permitted|permission denied/i.test(text)) return {name:'runtime-permission-blocked',message:`${cmd} ${operation||''} was blocked by the current runtime permissions.`.trim()};
  if(/could not connect|timed out|name or service not known|resolve endpoint|connection reset/i.test(text)) return {name:'network-unavailable',message:`${cmd} ${operation||''} could not reach its configured service.`.trim()};
  if(cmd==='docker'&&/cannot connect|daemon.+not running/i.test(text)) return {name:'docker-unavailable',message:'The configured Docker daemon is unavailable.'};
  return {name:`${cmd}-failed`,message:`${cmd} ${operation||''} failed (${code}).`.trim()};
}

function run(cmd, args, { cwd = ROOT, input, quiet = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, env: process.env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout=[],stderr=[];
    child.stdout.on('data', b => { stdout.push(Buffer.from(b)); }); child.stderr.on('data', b => { stderr.push(Buffer.from(b)); });
    child.on('error', reject);
    child.on('close', code => { const outBytes=Buffer.concat(stdout),errBytes=Buffer.concat(stderr); const out=outBytes.toString('utf8'),err=errBytes.toString('utf8');
      if(code===0) resolvePromise({out,outBytes,err});
      else {const failure=safeFailure(cmd,args[0],err,code),error=new Error(failure.message);error.name=failure.name;reject(error);}
    });
    child.stdin.end(input || '');
  });
}
async function withApprovedSource(fn) {
  const dir=await mkdtemp(resolve(tmpdir(),'abkp-approved-app-'));
  try {
    const archive=resolve(dir,'approved-app.tar'), source=resolve(dir,'source');
    await mkdir(source);
    await run('git',['cat-file','-e',`${APP_COMMIT}^{commit}`]);
    await run('git',['archive','--output',archive,APP_COMMIT]);
    await run('tar',['-xf',archive,'-C',source]);
    await symlink(resolve(ROOT,'node_modules'),resolve(source,'node_modules'),'dir');
    return await fn(source);
  } finally { await rm(dir,{recursive:true,force:true}); }
}
async function aws(args) {
  const { out } = await run('aws', [...args, '--region', REGION, '--profile', PROFILE, '--no-cli-pager', '--output', 'json']);
  return JSON.parse(out);
}
async function safeWrite(file, obj) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  const { rename } = await import('node:fs/promises'); await rename(temp, file);
}
async function withGitSource(fetchSource) {
  const dir=await mkdtemp(resolve(tmpdir(),'abkp-source-'));
  try {
    const gitDir=resolve(dir,'source.git');
    await run('git',['init','--bare',gitDir]);
    await run('git',['-C',gitDir,'remote','add','origin','https://github.com/abist-co-ltd/catia-agent-pipeline.git']);
    await run('git',['-C',gitDir,'fetch','--depth=1','--filter=blob:none','origin','+refs/heads/main:refs/remotes/origin/main']);
    const {out:commitOut}=await run('git',['-C',gitDir,'rev-parse','refs/remotes/origin/main']);
    const commitSha=commitOut.trim();
    const {out:treeOut}=await run('git',['-C',gitDir,'rev-parse',`${commitSha}^{tree}`]);
    const treeSha=treeOut.trim();
    const {out:blobOut}=await run('git',['-C',gitDir,'rev-parse',`${commitSha}:resources/expert_directives.json`]);
    const blobSha=blobOut.trim();
    const {out:sizeOut}=await run('git',['-C',gitDir,'cat-file','-s',blobSha]);
    const size=Number(sizeOut.trim());
    const {outBytes:bytes}=await run('git',['-C',gitDir,'show',`${commitSha}:resources/expert_directives.json`]);
    if(bytes.length!==size) throw new Error('Fixed upstream blob byte count is invalid.');
    const gitBlobHash=createHash(blobSha.length===40?'sha1':'sha256').update(`blob ${size}\0`).update(bytes).digest('hex');
    if(gitBlobHash!==blobSha) throw new Error('Fixed upstream Git blob hash check failed.');
    const treeEntries=async sha=>{
      const {out}=await run('git',['-C',gitDir,'ls-tree','-z',sha]);
      return out.split('\0').filter(Boolean).map(line=>{
        const tab=line.indexOf('\t'),meta=line.slice(0,tab).split(' '),name=line.slice(tab+1);
        const [mode,type,objectSha]=meta;
        const entry={mode,type,sha:objectSha,path:name};
        if(type==='blob'&&objectSha===blobSha) entry.size=size;
        return entry;
      });
    };
    const fetchImpl=async url=>{
      const path=new URL(url).pathname;
      let value;
      if(path.endsWith('/commits/main')) value={sha:commitSha,commit:{tree:{sha:treeSha}}};
      else if(path.includes('/git/trees/')) value={truncated:false,tree:await treeEntries(path.split('/').at(-1))};
      else if(path.endsWith(`/git/blobs/${blobSha}`)) value={sha:blobSha,size,encoding:'base64',content:bytes.toString('base64')};
      else return new Response(JSON.stringify({message:'Unsupported fixed-source Git route'}),{status:404});
      return new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
    };
    return await fetchSource({gitDir,commitSha,blobSha,fetchImpl});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
function sourceCommitFromManifest(m) { return m?.source?.commitSha || m?.source?.sourceCommit || null; }
function releaseDataHash(m) {
  const value=(m.projects||[]).map(p=>({projectId:p.projectId,mappingRevision:p.mappingRevision,versions:p.versions.map(v=>({id:v.id,sequence:v.sequence,contentSha256:v.contentSha256,sha256:v.sha256,directiveCount:v.directiveCount,snapshotKey:v.snapshotKey}))})).sort((a,b)=>a.projectId.localeCompare(b.projectId));
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function runtimeMapping(mapping) {
  if(mapping.sourceProjectIdField!=='project_id' || mapping.allowSharedTarget!==true || !Array.isArray(mapping.mappings)) throw new Error('Explicit shared-target mapping is not valid.');
  return mapping.mappings.map(x=>({sourceProjectId:x.sourceProjectId,internalProjectId:x.internalProjectId})).sort((a,b)=>a.sourceProjectId.localeCompare(b.sourceProjectId));
}
function mappingsEqual(left,right) {
  try { return JSON.stringify(runtimeMapping(left))===JSON.stringify([...right].map(x=>({sourceProjectId:x.sourceProjectId,internalProjectId:x.internalProjectId})).sort((a,b)=>a.sourceProjectId.localeCompare(b.sourceProjectId))); }
  catch { return false; }
}
function imageTag(hash) { return `ledger-${hash}-${APP_COMMIT.slice(0, 40)}`; }
function appImage(td) {
  const c = td.containerDefinitions.find(x => x.essential && /app|web|server/i.test(x.name)) || td.containerDefinitions.find(x => x.essential);
  if (!c) throw new Error('No essential application container in current task definition.');
  return c;
}
function taskPayload(td, image) {
  const p = structuredClone(td); for (const k of ['taskDefinitionArn','revision','status','requiresAttributes','compatibilities','registeredAt','registeredBy','deregisteredAt','deleteRequestedAt']) delete p[k];
  const c = appImage(p); c.image = image; return p;
}
async function writeReceipt(status, fields = {}) {
  const completedAt = new Date().toISOString();
  const startedAt = INVOCATION_STARTED_AT || completedAt;
  const receipt = { operation: 'ABKP-Operations', status, applicationCommit: APP_COMMIT, at: completedAt, startedAt, completedAt, durationMs: Math.max(0, Date.parse(completedAt)-Date.parse(startedAt)), ...INVOCATION, ...fields };
  await safeWrite(resolve(LOG_DIR, 'latest.json'), receipt);
  await safeWrite(resolve(LOG_DIR, `run-${receipt.at.replace(/[:.]/g,'-')}-${process.pid}.json`), receipt);
  return receipt;
}
async function withRunLock(fn) {
  await mkdir(LOG_DIR,{recursive:true,mode:0o700});
  const lock=resolve(LOG_DIR,'active.lock'); let handle;
  try { handle=await open(lock,'wx',0o600); }
  catch(error) {
    if(error.code==='EEXIST') throw new Error('Another ABKP-Operations run is active; refusing concurrent sync or deployment.');
    throw error;
  }
  try { await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()})); return await fn(); }
  finally { await handle.close(); await rm(lock,{force:true}); }
}
async function getStableService() {
  const x = await aws(['ecs','describe-services','--cluster',CLUSTER,'--services',SERVICE]);
  if (x.services?.length !== 1) throw new Error('Configured ECS service not found.');
  const s = x.services[0];
  const primary=s.deployments?.find(d=>d.status==='PRIMARY')||s.deployments?.[0];
  const taskDefinition=s.taskDefinition||primary?.taskDefinition;
  // Canary deployments can retain a completed ACTIVE task set briefly after the
  // PRIMARY deployment is healthy. Treat that as stable, but never accept any
  // incomplete rollout or a task-count mismatch.
  const unsettled = (s.deployments || []).some(d => d.rolloutState && d.rolloutState !== 'COMPLETED');
  if (s.status !== 'ACTIVE' || !taskDefinition || !s.deployments?.length || s.runningCount !== s.desiredCount || s.pendingCount !== 0 || primary?.rolloutState !== 'COMPLETED' || unsettled) throw new Error('ECS service is not stable; refusing to publish.');
  return {...s,taskDefinition};
}
async function waitForStableService(timeoutMs=12*60*1000) {
  const end=Date.now()+timeoutMs;
  while(Date.now()<end) {
    const x=await aws(['ecs','describe-services','--cluster',CLUSTER,'--services',SERVICE]);
    const s=x.services?.[0], primary=s?.deployments?.find(d=>d.status==='PRIMARY')||s?.deployments?.[0];
    const unsettled=(s?.deployments||[]).some(d=>d.rolloutState&&d.rolloutState!=='COMPLETED');
    if(s?.status==='ACTIVE'&&primary?.rolloutState==='COMPLETED'&&!unsettled&&s.runningCount===s.desiredCount&&s.pendingCount===0) return s;
    await sleep(5000);
  }
  throw new Error('ECS deployment did not reach a healthy completed state before the bounded wait expired.');
}
async function check() {
  assertRuntimeConfig();
  await run('git',['cat-file','-e',`${APP_COMMIT}^{commit}`]);
  const manifest = JSON.parse(await readFile(resolve(DATA,'index.json'),'utf8'));
  const mapping = JSON.parse(await readFile(MAP,'utf8'));
  if (!manifest.projects?.length || !mapping.allowSharedTarget || !mapping.mappings?.length) throw new Error('V2 catalog or explicit shared-target mapping is unavailable.');
  const {out:sourceOut}=await run('git',['ls-remote','https://github.com/abist-co-ltd/catia-agent-pipeline.git','refs/heads/main']);
  const sourceSha=sourceOut.trim().split(/\s+/)[0]; if(!/^[a-f0-9]{40,64}$/.test(sourceSha||'')) throw new Error('Fixed upstream main ref could not be resolved.');
  const service = await getStableService();
  const td = (await aws(['ecs','describe-task-definition','--task-definition',service.taskDefinition])).taskDefinition;
  const env = Object.fromEntries((appImage(td).environment || []).map(x=>[x.name,x.value]));
  let productionMapping; try { productionMapping=JSON.parse(env.LEDGER_V2_PROJECT_MAP||'null'); } catch { productionMapping=null; }
  const dataHash=releaseDataHash(manifest), targetTag = imageTag(dataHash);
  return { ready: true, applicationCommit: APP_COMMIT, localCatalogHash: manifest.catalogHash, releaseDataHash:dataHash, localLatestCounts: manifest.projects.flatMap(p=>p.versions.map(v=>v.directiveCount)), sourceCommit: sourceSha, sourceChangedSinceSync: sourceSha !== sourceCommitFromManifest(manifest), awsAccount: ACCOUNT, taskDefinition: service.taskDefinition, image: appImage(td).image, targetImageTag: targetTag, dockerConfigured: await run('docker',['info','--format','{{.ServerVersion}}']).then(()=>true).catch(()=>false), projectBindingPresent: Boolean(env.LEDGER_PROJECT_ID), v2MapPresent: Array.isArray(productionMapping), v2DataDirPresent: Boolean(env.LEDGER_V2_DATA_DIR), mappingMatches: mappingsEqual(mapping,productionMapping||[]) };
}
async function dryRun() {
  // The committed V2 sync suite uses isolated synthetic fixtures, including content-changed and
  // unchanged reruns. It does not call GitHub, Docker, ECR, ECS, or touch the real ledger store.
  const {out}=await withApprovedSource(source=>run('node',['--test',resolve(source,'tests/ledger-sync-v2.test.js')],{cwd:source}));
  const summary = out.match(/# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)/);
  if (!summary || Number(summary[4]) !== 0) throw new Error('Synthetic V2 sync changed/no-change suite did not pass.');
  return await writeReceipt('dry-run-passed',{ testFile:'tests/ledger-sync-v2.test.js', tests:Number(summary[1]), passed:Number(summary[3]), failed:Number(summary[4]), skipped:Number(summary[6]), isolatedSyntheticData:true, productionWrites:false });
}
async function sync() {
  assertRuntimeConfig();
  const mapping = JSON.parse(await readFile(MAP,'utf8'));
  return withApprovedSource(async source=>{
    const mod=await import(`${pathToFileURL(resolve(source,'scripts/ledger-sync.mjs')).href}?ops=${APP_COMMIT}`);
    return withGitSource(async ({fetchImpl})=>{
      const result=await mod.syncLedgerV2({mappings:mapping,outputDir:DATA,token:'git-helper-read-only',fetchImpl});
      return {changed:result.changed,versionId:result.version?.id,directiveCount:result.version?.directiveCount,catalogHash:result.manifest?.catalogHash,releaseDataHash:releaseDataHash(result.manifest),sourceCommit:result.sourceCheck?.commitSha,sourceBlobSha:result.sourceCheck?.blobSha};
    });
  });
}
async function deploy(catalog) {
  assertRuntimeConfig();
  const identity=await aws(['sts','get-caller-identity']); if(identity.Account!==ACCOUNT) throw new Error('AWS account mismatch.');
  const service=await getStableService(); const described=await aws(['ecs','describe-task-definition','--task-definition',service.taskDefinition]);
  const td=described.taskDefinition, container=appImage(td);
  const env=Object.fromEntries((container.environment||[]).map(x=>[x.name,x.value]));
  const localMapping=JSON.parse(await readFile(MAP,'utf8'));
  let deployedMapping; try{deployedMapping=JSON.parse(env.LEDGER_V2_PROJECT_MAP||'null');}catch{deployedMapping=null;}
  if(!env.LEDGER_PROJECT_ID || !Array.isArray(deployedMapping) || !mappingsEqual(localMapping,deployedMapping)) throw new Error('Production ledger authorization config is missing or differs from the approved local mapping.');
  const platform=td.runtimePlatform?.cpuArchitecture==='ARM64'?'linux/arm64':'linux/amd64';
  const tag=imageTag(catalog.releaseDataHash), registry=`${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com`, uri=`${registry}/${REPO}:${tag}`;
  const prior=service.taskDefinition;
  const existing=await aws(['ecr','describe-images','--repository-name',REPO,'--image-ids',`imageTag=${tag}`]).catch(()=>null);
  let digest=existing?.imageDetails?.[0]?.imageDigest;
  if(!digest) {
    const stage=await mkdtemp(resolve(tmpdir(),'abkp-ops-'));
    try {
      const archive=resolve(stage,'approved-app.tar');
      await run('git',['archive','--output',archive,APP_COMMIT],{cwd:ROOT});
      await run('tar',['-xf',archive,'-C',stage]);
      await cp(DATA,resolve(stage,'resources/ledgers/v2'),{recursive:true,force:true});
      await run('docker',['buildx','inspect','--bootstrap']);
      await run('docker',['buildx','build','--platform',platform,'--load','--file','deploy/Dockerfile.ecs','--tag',uri,'.'],{cwd:stage});
      const smoke=`import{readFileSync}from'node:fs';import{createHash}from'node:crypto';import{resolve,sep}from'node:path';import{parseLedgerV2}from'/app/shared/directives.js';const root='/app/resources/ledgers/v2';const m=JSON.parse(readFileSync(root+'/index.json','utf8'));if(m.catalogHash!==process.argv[1])throw Error('catalog hash');for(const p of m.projects)for(const v of p.versions){const f=resolve(root,v.snapshotKey);if(!f.startsWith(root+sep))throw Error('path');const b=readFileSync(f);if(createHash('sha256').update(b).digest('hex')!==v.sha256||parseLedgerV2(b.toString('utf8')).directives.length!==v.directiveCount)throw Error('snapshot integrity')}console.log('V2 catalog verified')`;
      await run('docker',['run','--rm','--network','none','--entrypoint','node',uri,'--input-type=module','-e',smoke,catalog.catalogHash]);
      const password=(await run('aws',['ecr','get-login-password','--region',REGION,'--profile',PROFILE,'--no-cli-pager'])).out.trim();
      if(!password) throw new Error('ECR login credential unavailable.');
      await run('docker',['login','--username','AWS','--password-stdin',registry],{input:`${password}\n`});
      await run('docker',['push',uri]);
      const pushed=await aws(['ecr','describe-images','--repository-name',REPO,'--image-ids',`imageTag=${tag}`]); digest=pushed.imageDetails?.[0]?.imageDigest;
      if(!IMAGE_RE.test(digest||'')) throw new Error('Pushed ECR image digest could not be verified.');
    } finally { await rm(stage,{recursive:true,force:true}); }
  }
  if(!IMAGE_RE.test(digest||'')) throw new Error('ECR image is unavailable for the target catalog.');
  const image=`${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${REPO}@${digest}`;
  if(container.image===image) return { status:'unchanged', image, digest, taskDefinition:prior };
  const current=await getStableService(); if(current.taskDefinition!==prior) throw new Error('ECS changed concurrently; refusing stale task update.');
  const payload=taskPayload(td,image), temp=await writeTaskTemp(payload); let result;
  try { result=await aws(['ecs','register-task-definition','--cli-input-json',`file://${temp.file}`]); } finally { await rm(temp.dir,{recursive:true,force:true}); }
  const next=result.taskDefinition.taskDefinitionArn;
  try {
    await aws(['ecs','update-service','--cluster',CLUSTER,'--service',SERVICE,'--task-definition',next]);
    await waitForStableService();
    const final=await getStableService(); if(final.taskDefinition!==next) throw new Error('ECS did not remain on the new task definition.');
    const ready=await fetch(`${PRODUCTION_URL}/api/health/ready`,{signal:AbortSignal.timeout(10000)}); if(!ready.ok) throw new Error(`Production readiness returned HTTP ${ready.status}.`);
    return {status:'deployed',image,digest,previousTaskDefinition:prior,taskDefinition:next,ready:true};
  } catch(error) {
    await aws(['ecs','update-service','--cluster',CLUSTER,'--service',SERVICE,'--task-definition',prior]);
    await waitForStableService().catch(()=>{});
    throw new Error(`Release failed; rollback to prior task definition was requested (${error.message}).`);
  }
}
async function writeTaskTemp(payload) {
  const dir=await mkdtemp(resolve(tmpdir(),'abkp-td-')); const file=resolve(dir,'task.json'); await writeFile(file,JSON.stringify(payload),{mode:0o600}); return {dir,file};
}
async function main() {
  const [mode,arg]=process.argv.slice(2);
  INVOCATION_STARTED_AT = new Date().toISOString();
  try {
    if(mode==='check') { console.log(JSON.stringify(await check(),null,2)); return; }
    if(mode==='precheck') { const c=await check(); console.log(JSON.stringify(c)); if(!c.dockerConfigured || !c.projectBindingPresent || !c.v2MapPresent || !c.v2DataDirPresent || !c.mappingMatches) throw new Error('A required Docker, stable ECS, or authorized ledger-map prerequisite is unavailable; scheduled run skipped.'); return; }
    if(mode==='dry-run') { console.log(JSON.stringify(await dryRun(),null,2)); return; }
    if(mode==='status') { try { console.log(await readFile(resolve(LOG_DIR,'latest.json'),'utf8')); } catch { console.log('{"status":"no-runs"}'); } return; }
    if(mode==='rollback') {
      assertRuntimeConfig();
      const prefix=`arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/`;
      if(!arg || !arg.startsWith(prefix) || !/^[^:]+:\d+$/.test(arg.slice(prefix.length))) throw new Error('rollback requires an exact task-definition ARN in the configured account and region.');
      await withRunLock(async()=>{await getStableService(); await aws(['ecs','update-service','--cluster',CLUSTER,'--service',SERVICE,'--task-definition',arg]); await waitForStableService(); console.log(JSON.stringify(await writeReceipt('rolled-back',{taskDefinition:arg}),null,2));}); return;
    }
    if(mode!=='run'&&mode!=='retry') throw new Error('Usage: node operations/abkp-operations.mjs <run|check|dry-run|status|retry|rollback <task-definition-arn>>');
    await withRunLock(async()=>{
      const synced=await sync();
      INVOCATION.changed=Boolean(synced.changed);
      // A failed deployment is retried idempotently on the next run; old snapshots are never removed.
      INVOCATION.deploymentAttempted=true;
      const released=await deploy(synced);
      INVOCATION.deployed=released.status==='deployed';
      console.log(JSON.stringify(await writeReceipt(released.status,{...synced,...released,deployed:INVOCATION.deployed}),null,2));
    });
  } catch(error) {
    const result=await writeReceipt('failed',{errorCategory:error.name||'Error',reason:String(error.message||'operation failed').slice(0,500)}).catch(()=>null);
    console.error(JSON.stringify(result||{status:'failed',reason:String(error.message||'operation failed').slice(0,500)})); process.exitCode=1;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) main();
