import {resolve,join} from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
import {cmd,git,read,write,sha,validateTask,key,prepare,newOutput,requireThat,normalize,message} from './common.mjs';
import {ask} from './provider.mjs';
import {applyHarness} from './harness.mjs';
const usage='node src/run.mjs --manifest PATH --agent-review PATH --config PATH --out NEW_DIR --limit N --max-run-tokens N [--seed ORDERING_SEED]';
function getArgs(argv){
  const o={};for(let i=0;i<argv.length;i+=2){requireThat(/^--(manifest|agent-review|config|out|limit|seed|max-run-tokens)$/.test(argv[i])&&argv[i+1],usage);o[argv[i].slice(2)]=argv[i+1];}
  for(const k of ['manifest','agent-review','config','out','limit','max-run-tokens'])requireThat(o[k],usage);
  return o;
}
function summary(u){const x={prompt_tokens:0,completion_tokens:0,total_tokens:0,time_in_ms:0};for(const a of u.filter(Boolean))for(const k of Object.keys(x))x[k]+=a[k]??0;return x;}
async function main(){
 const o=getArgs(process.argv.slice(2));const config=read(o.config),manifest=read(o.manifest);
 requireThat(Array.isArray(manifest)&&manifest.length>0,'invalid manifest');
 requireThat(Array.isArray(config.models)&&config.models.length===2&&config.models[0].family!==config.models[1].family,'configure 2 distinct families');
 for(const spec of config.models)requireThat(process.env[spec.baseUrlEnv]&&process.env[spec.keyEnv],`missing provider configuration for ${spec.identity}; no model runs started`);
 const budget=config.budget;for(const k of ['maxCalls','maxCompletionTokens','maxTotalTokens','maxPerCall','maxInputBytes','timeoutMs'])requireThat(Number.isSafeInteger(budget[k])&&budget[k]>0,'invalid budget '+k);
 const limit=Number(o.limit);requireThat(Number.isSafeInteger(limit)&&limit>0&&limit<=manifest.length,'explicit valid limit required');
 requireThat(Number.isSafeInteger(config.maxVerificationsPerTask)&&config.maxVerificationsPerTask>=0,'invalid verification cap');
 const maximumRoleRuns=limit*(2+config.maxVerificationsPerTask);const plannedTokenCeiling=maximumRoleRuns*budget.maxTotalTokens;const cap=Number(o['max-run-tokens']);requireThat(Number.isSafeInteger(cap)&&cap>0&&Number.isSafeInteger(plannedTokenCeiling)&&plannedTokenCeiling<=cap,`planned upper token allowance ${plannedTokenCeiling} exceeds explicit run allowance ${cap}; change budget/limit deliberately`);
 const tasks=manifest.map(validateTask).sort((a,b)=>sha((o.seed??'pilot-v1')+key(a)).localeCompare(sha((o.seed??'pilot-v1')+key(b)))).slice(0,limit);
 requireThat(new Set(tasks.map(key)).size===tasks.length,'duplicate benchmark tasks');
 const ar=resolve(o['agent-review']),bin=join(ar,'src/cli/main.mjs'),out=resolve(o.out);requireThat(existsSync(bin),'missing harness checkout');
 const revision=git(ar,['rev-parse','HEAD']).trim();requireThat(revision===config.agentReviewRevision,'agent-review version mismatch');
 requireThat(git(ar,['status','--porcelain']).trim()==='','agent-review checkout is dirty');
 newOutput(out);write(join(out,'run.json'),{experiment:'controlled-repository-tool-ablations',startedAt:new Date().toISOString(),agentReviewRevision:revision,manifestDigest:sha(readFileSync(o.manifest,'utf8')),configDigest:sha(config),models:config.models,budget,maximumRoleRuns,plannedTokenCeiling,maxProviderCalls:maximumRoleRuns*budget.maxCalls,approvedTokenAllowance:cap,seed:o.seed??'pilot-v1',tasks:tasks.map(key),warnings:['Provider tool loop is controlled, not native-product UI. Same first-stage candidate outputs reused for baseline and harness arms. No model access to gold, original PR comments, arbitrary command or URLs via this worker. Model pretraining contamination remains possible. Cost is not inferred when provider price is unavailable.']});
 const statuses=[];
 for(const p of tasks){
   const k=key(p);let transcript=[];let taskUsage=[];const taskout=join(out,'tasks',k),repo=join(taskout,'checkout');write(join(taskout,'task.json'),p);
   const begin=Date.now();
   try{
     const {diff,mergeBase}=prepare(repo,p);write(join(taskout,'checkout.json'),{head:p.head,base:p.base,mergeBase,diffDigest:sha(diff)});
     const reviewers=[];
     for(let i=0;i<2;i++){
       const spec=config.models[i];const val=await ask({spec,repo,p,diff,role:'review',lens:'correctness',budget,transcript});
       taskUsage.push(val.usage);reviewers.push({identity:spec.identity,family:spec.family,findings:val.reply.findings});
       const output=normalize(p,'controlled-'+(i?'B':'A'),val.reply.findings.map(f=>({...f,message:message(f)})),val.usage);
       write(join(out,'findings','controlled-'+(i?'B':'A'),k+'.json'),output);
     }
     const raw=reviewers.flatMap(c=>c.findings);write(join(out,'findings','pair-raw',k+'.json'),normalize(p,'pair-raw',raw.map(f=>({...f,message:message(f)})),summary(taskUsage)));
     let verifies=0;
     const res=await applyHarness({bin,repo,p,out:taskout,candidates:reviewers,verify:async({candidate,other})=>{
       requireThat(++verifies<=config.maxVerificationsPerTask,'verification cap reached: task incomplete');
       const spec=config.models.find(s=>s.identity===other.identity);
       const val=await ask({spec,repo,p,diff,role:'verify',candidate,lens:'correctness',budget,transcript});
       taskUsage.push(val.usage);return val;
     }});
     write(join(out,'findings','pair-verified',k+'.json'),normalize(p,'pair-verified',res.findings.map(f=>({...f,message:message(f)})),summary(taskUsage)));
     write(join(taskout,'review-outcome.json'),{rawCount:raw.length,finalCount:res.findings.length,dropped:res.dropped,disputed:res.disputed,coverage:res.coverage,humanPending:res.humanPending,usage:summary(taskUsage),wallMs:Date.now()-begin});
     statuses.push({key:k,status:'complete',wallMs:Date.now()-begin});
   }catch(e){statuses.push({key:k,status:'failed',reason:String(e.message).slice(0,3000),wallMs:Date.now()-begin});}
   finally{write(join(taskout,'transcript.json'),transcript);write(join(out,'coverage.json'),{expected:tasks.length,completed:statuses.filter(s=>s.status==='complete').length,failed:statuses.filter(s=>s.status==='failed').length,statuses,scoreable:statuses.length===tasks.length&&statuses.every(s=>s.status==='complete')});}
 }
 if(statuses.some(s=>s.status!=='complete'))process.exitCode=1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
