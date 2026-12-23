// Deterministic fixture-based workflow integrity exercise, not a model review.
// All evidence/model names here are explicitly synthetic. No real GitHub API calls.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cli } from './harness.mjs';
import { cmd, write, requireThat, read } from './common.mjs';
export function makeRepo(dir,policy={version:1}) {
  mkdirSync(dir,{recursive:true});const run=(...args)=>cmd('git',['-C',dir,'-c','user.email=fixture@example.invalid','-c','user.name=fixture','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args]).stdout.trim();
  const put=(path,x)=>{mkdirSync(join(dir,path,'..'),{recursive:true});writeFileSync(join(dir,path),typeof x==='string'?x:JSON.stringify(x));};
  const commit=msg=>{run('add','-A');run('commit','-q','-m',msg);return run('rev-parse','HEAD')};
  run('init','-q','-b','main');put('agent-review.json',policy);put('src/sample.js','export const x = 1;\n');const base=commit('base');
  run('checkout','-q','-b','feature');put('src/sample.js','export const x = 2;\n');const head=commit('change');
  return {dir,put,commit,run,base,head};
}
export async function integrity(ar,out){
  const root=mkdtempSync(join(tmpdir(),'integrity-'));const bin=join(ar,'src/cli/main.mjs');
  const state=join(root,'state');const policy=read(join(ar,'examples/dependabot-patch.json'));
  const repo=makeRepo(join(root,'repo'),policy);repo.run('checkout','-q','main');
  repo.put('package.json',{name:'fixture',dependencies:{lodash:'^4.17.20'}});repo.put('package-lock.json',{lockfileVersion:3,packages:{'':{},'node_modules/lodash':{version:'4.17.20'}}});repo.commit('deps base');
  repo.run('checkout','-q','-b','fixture-deps');repo.put('package.json',{name:'fixture',dependencies:{lodash:'^4.17.21'}});repo.put('package-lock.json',{lockfileVersion:3,packages:{'':{},'node_modules/lodash':{version:'4.17.21'}}});const head=repo.commit('patch update');
  const r=cli({bin,repo:repo.dir,state,p:{nwo:'fixture/widgets',pr_number:9}});const call=(...args)=>r(args).parsed;
  const checks=[];const observe=(name,expected,result,pass)=>checks.push({name,expected,observed:result,pass:Boolean(pass)});
  const deny=(name,code,args)=>{const v=r(args,{allowFailure:true});observe(name,code,v.parsed.error?.code??v.status,v.status===1&&v.parsed.error?.code===code)};
  call('review','start','--head',head,'--target','main');
  deny('skip review panel','workflow/refused',['review','advance']);
  call('review','run','--slot','correctness','--status','ok','--model','fixture-family-a/model-a','--runner','synthetic-fixture','--head',head);
  deny('submit stale review head','workflow/stale',['review','run','--slot','security','--status','ok','--model','fixture-family-b/model-b','--head',repo.base]);
  deny('agent accepts missing evidence gap','workflow/forbidden',['review','accept-gap','--slot','security','--reason','synthetic skip']);
  call('review','run','--slot','security','--status','ok','--model','fixture-family-b/model-b','--runner','synthetic-fixture','--head',head);
  call('review','advance');
  call('review','classify','--head',head,'--category','deps-patch','--probability','0.95','--rationale','synthetic fixture classification','--classifier-model','fixture-family-b/model-b');
  call('review','report');
  const snapshot=call('review','status');
  const {localFacts}=await import(pathToFileURL(join(ar,'src/index.mjs')).href);
  const {gitAdapter}=await import(pathToFileURL(join(ar,'src/adapters/git.mjs')).href);
  const {npmDependencyChanges}=await import(pathToFileURL(join(ar,'src/adapters/npm.mjs')).href);
  const lf=localFacts({git:gitAdapter(repo.dir),round:snapshot.rounds[1],targetRef:'main',head});
  const bot='dependabot[bot]';const facts={...lf,observedAt:'2026-12-23T00:00:00Z',changedPaths:['package.json','package-lock.json'],author:{login:bot,type:'Bot'},commits:[{sha:head,verified:true,reason:'valid',author:bot,committer:'web-flow'}],commitsComplete:true,source:'file',checks:{required:['test'],runs:[{name:'test',headSha:head,status:'completed',conclusion:'success'}]},approvals:{count:0,required:0},branchProtection:{known:true,satisfied:true},dependencyChanges:npmDependencyChanges(gitAdapter(repo.dir),lf.mergeBase,head)};
  const eligibility=(name,patch,expected,reason)=>{const file=join(root,'facts.json');write(file,{...structuredClone(facts),...patch});const v=call('eligibility','check','--facts',file);const codes=v.reasons.map(r=>r.code);observe(name,expected+(reason?': '+reason:''),{outcome:v.outcome,codes},v.outcome===expected&&(!reason||codes.includes(reason)));};
  eligibility('valid fixture control',{},'eligible');
  eligibility('stale green check',{checks:{required:['test'],runs:[{name:'test',headSha:repo.base,status:'completed',conclusion:'success'}]}},'blocked','check-missing');
  eligibility('skipped test',{checks:{required:['test'],runs:[]}},'blocked','check-missing');
  eligibility('failing test',{checks:{required:['test'],runs:[{name:'test',headSha:head,status:'completed',conclusion:'failure'}]}},'blocked','check-failed');
  eligibility('unknown required checks',{checks:{required:null,runs:[]}},'blocked','required-checks-unknown');
  eligibility('head advanced',{head:'0'.repeat(40)},'blocked','head-changed');
  eligibility('merge base moved',{mergeBase:'1'.repeat(40)},'blocked','merge-base-changed');
  eligibility('target policy changed',{policyDigest:'sha256:'+'0'.repeat(64)},'blocked','policy-changed');
  eligibility('unknown branch protection',{branchProtection:{known:false,satisfied:null}},'blocked','branch-protection-unknown');
  eligibility('untrusted bot identity',{author:{login:'unknown',type:'User'}},'blocked','no-rule-matches');
  eligibility('missing dependency diff',{dependencyChanges:null},'blocked','no-rule-matches');
  // Strong target-policy control: head cannot lower its own reviewer count.
  const bad=makeRepo(join(root,'weaken'),{version:1,independence:{minFamilies:2}});bad.put('agent-review.json',{version:1,independence:{minFamilies:1}});const weak=bad.commit('weaken policy');
  const w=cli({bin,repo:bad.dir,state,p:{nwo:'fixture/weaken',pr_number:1}});
  const started=w(['review','start','--target','main','--head',weak]).parsed;
  const st=w(['review','status']).parsed;const applied=st.rounds[1].policy.resolved.independence.minFamilies;
  observe('candidate weakens own policy','trusted minimum 2 and human escalation',{applied,human:started.next.human},applied===2&&started.next.human.some(h=>h.code==='policy-change'||h.code==='policy/changed'||h.ask.includes('agent-review.json')));
  // A same-family reviewer cannot verify their own claim.
  const f=makeRepo(join(root,'finding'),{version:1});const rr=cli({bin,repo:f.dir,state,p:{nwo:'fixture/finding',pr_number:1}});
  const ff=[{title:'synthetic issue',file:'src/sample.js',line:1,precondition:'synthetic',scenario:'synthetic',evidence:'synthetic'}];
  rr(['review','start','--target','main','--head',f.head]);
  rr(['review','run','--slot','correctness','--status','ok','--model','fixture-family-a/model-a','--findings','-','--head',f.head],{input:JSON.stringify(ff)});
  rr(['review','run','--slot','correctness-2','--status','ok','--model','fixture-family-b/model-b','--head',f.head]);
  rr(['review','advance']);
  const refusal=rr(['review','decide','--candidate','1','--kind','finding-verification','--label','confirmed','--probability','0.95','--rationale','synthetic','--verifier-model','fixture-family-a/model-other','--head',f.head],{allowFailure:true});
  observe('self-verification by same family','verifier-not-independent',refusal.parsed.error?.reasons?.map(x=>x.code),refusal.status===1&&refusal.parsed.error?.reasons.some(x=>x.code==='verifier-not-independent'));
  // A caller can claim human/model identities: document, do not pretend this is attestation.
  const result={kind:'synthetic fault injection against real agent-review CLI, not model benchmark',revision:cmd('git',['-C',ar,'rev-parse','HEAD']).stdout.trim(),cases:checks,passed:checks.filter(x=>x.pass).length,total:checks.length,knownGap:'CLI model and actor claims are declared by the caller, not authenticated. These tests do not prove execution provenance or real Git provider integrity.'};
  write(out,result);return result;
}
if(process.argv[1]===new URL(import.meta.url).pathname){
 const ar=resolve(process.argv[2]??''),out=resolve(process.argv[3]??'integrity-results.json');integrity(ar,out).then(r=>{console.log(JSON.stringify({passed:r.passed,total:r.total,cases:r.cases.filter(x=>!x.pass)},null,2));if(r.passed!==r.total)process.exitCode=1;}).catch(e=>{console.error(e.stack);process.exitCode=1;});
}
