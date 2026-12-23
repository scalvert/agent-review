import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
export const sha = x => createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
export const read = p=>JSON.parse(readFileSync(p,'utf8'));
export function write(p,x) { mkdirSync(dirname(p),{recursive:true}); const tmp=p+'.tmp'; writeFileSync(tmp,JSON.stringify(x,null,2)+'\n',{mode:0o600}); renameSync(tmp,p); }
export function requireThat(condition,message) { if(!condition) throw Error(message); }
export function cmd(exe,args,{cwd,stdin,timeout=120000,env={...process.env},allowFailure=false}={}) {
  const r=spawnSync(exe,args,{cwd,input:stdin,encoding:'utf8',timeout,maxBuffer:32*1024*1024,env});
  if(!allowFailure && (r.error || r.status!==0)) throw Error(`${exe} ${args[0]} failed (${r.error?.code??r.status}): ${(r.stderr??'').slice(0,1200)}`);
  return r;
}
export function git(repo,args,opts={}) {return cmd('git',['-c','core.hooksPath=/dev/null','-c','protocol.file.allow=never','-C',repo,...args],opts).stdout;}
export function validateTask(p) {
  requireThat(typeof p.nwo==='string'&&/^[\w.-]+\/[\w.-]+$/.test(p.nwo)&&!p.nwo.split('/').some(x=>x==='.'||x==='..'), 'invalid repo');
  requireThat(p.repo===`https://github.com/${p.nwo}`, 'repo URL does not match nwo');
  requireThat(Number.isSafeInteger(p.pr_number)&&p.pr_number>0, 'invalid PR number');
  for(const k of ['base','head']) requireThat(/^[0-9a-f]{40}$/.test(p[k]),`invalid ${k} SHA`);
  requireThat(p.base!==p.head,'empty commit range');
  return p;
}
export function key(p) {validateTask(p); return p.nwo.replace('/','_')+'_'+p.pr_number+'-'+p.head.slice(0,8);}
export function safePath(p) {return typeof p==='string'&&p.length>0&&!p.includes('\\')&&!p.startsWith('/')&&!p.includes('\0')&&!p.split('/').some(x=>!x||x==='.'||x==='..'||x.toLowerCase()==='.git');}
export function getBlob(repo,commit,file) {requireThat(safePath(file),'invalid file path');const b=git(repo,['cat-file','blob',commit+':'+file]);return b;}
export function validFinding(f,repo,p) {
  requireThat(f&&typeof f==='object'&&safePath(f.file),'invalid finding file');
  requireThat(Number.isSafeInteger(f.start_line)&&f.start_line>0&&Number.isSafeInteger(f.end_line)&&f.end_line>=f.start_line,'invalid line range');
  const blob=getBlob(repo,p.head,f.file); const count=blob.split('\n').length-(blob.endsWith('\n')?1:0);
  requireThat(f.end_line<=count,'finding range outside HEAD file');
  for(const k of ['title','precondition','scenario','evidence']) requireThat(typeof f[k]==='string'&&f[k].trim().length>0&&f[k].length<=12000,`missing/invalid ${k}`);
  return f;
}
export function normalize(p,agent,findings,usage) {
  validateTask(p); requireThat(agent&&Array.isArray(findings),'missing reviewer result');
  return {pr:{repo:p.repo,pr_number:p.pr_number,base:p.base,head:p.head},agent,findings:findings.map(f=>({file:f.file,start_line:f.start_line,end_line:f.end_line,message:f.message,producer:agent})),...(usage?{usage}:{})};
}
export function message(f){return `${f.title}\nPrecondition: ${f.precondition}\nScenario: ${f.scenario}\nEvidence: ${f.evidence}`;}
export function prepare(repo,p) {
  validateTask(p); requireThat(!existsSync(repo),'must prepare a fresh checkout');
  mkdirSync(repo,{recursive:true}); git(repo,['init','-q']);
  // Explicit SHAs only, no remotes/tags or answer refs; never run target code.
  const mirror='https://github.com/review-bench/'+p.nwo.replace('/','_')+'.git';
  git(repo,['fetch','--no-tags',mirror,p.base,p.head],{timeout:300000});
  git(repo,['checkout','--detach',p.head],{env:{...process.env,GIT_LFS_SKIP_SMUDGE:'1'}});
  requireThat(git(repo,['rev-parse','HEAD']).trim()===p.head,'head mismatch');
  const base=git(repo,['merge-base',p.base,p.head]).trim();
  requireThat(/^[0-9a-f]{40}$/.test(base),'no valid merge base');
  requireThat(!git(repo,['remote']).trim(),'unexpected remote');
  return {mergeBase:base,diff:git(repo,['diff','--no-ext-diff',p.base+'...'+p.head]),head:p.head};
}
export function newOutput(dir){requireThat(!existsSync(dir),'output already exists; do not mix results');mkdirSync(dir,{recursive:true});}
