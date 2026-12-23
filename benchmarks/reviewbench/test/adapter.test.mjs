import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {safePath,validateTask,validFinding,normalize,read} from '../src/common.mjs';
import {applyHarness} from '../src/harness.mjs';
import {makeRepo} from '../src/integrity.mjs';
import {ask} from '../src/provider.mjs';
const ar=resolve(process.env.AGENT_REVIEW_ROOT??'/tmp/agent-review-eval/agent-review');
const fresh=()=>mkdtempSync(join(tmpdir(),'bench-adapter-'));
const fixture=()=>{const repo=makeRepo(join(fresh(),'checkout'));return {...repo,p:{repo:'https://github.com/example/fixture',nwo:'example/fixture',pr_number:1,head:repo.head,base:repo.base,title:'fixture',body:''}}};
const finding=(title='one')=>({title,file:'src/sample.js',start_line:1,end_line:1,precondition:'synthetic precondition',scenario:'synthetic scenario',evidence:'synthetic evidence'});
test('normalization requires pinned identity and safe paths',()=>{
 const f=fixture();assert.equal(validateTask(f.p),f.p);assert.throws(()=>validateTask({...f.p,repo:'https://elsewhere.invalid'}),/URL/);
 for(const path of ['/abs','../bad','a/../bad','x\\bad','.git/config','x//y'])assert.equal(safePath(path),false,path);
 assert.throws(()=>validFinding({...finding(),end_line:2},f.dir,f.p),/outside/);
 assert.throws(()=>validFinding({...finding(),file:'../outside'},f.dir,f.p),/file/);
 assert.throws(()=>validFinding({...finding(),evidence:''},f.dir,f.p),/evidence/);
 assert.equal(validFinding(finding(),f.dir,f.p).title,'one');
 assert.deepEqual(normalize(f.p,'x',[{...finding(),message:'claim'}]).findings,[{file:'src/sample.js',start_line:1,end_line:1,message:'claim',producer:'x'}]);
});
test('real harness CLI raw and verified membership, two synthetic fixture identities',async()=>{
 const f=fixture(),out=fresh();
 const candidates=[{identity:'fixture-a/model-a',family:'fixture-a',findings:[finding('keep')]},{identity:'fixture-b/model-b',family:'fixture-b',findings:[finding('drop'),finding('unclear')]}];
 const results=await applyHarness({bin:join(ar,'src/cli/main.mjs'),repo:f.dir,p:f.p,out,candidates,verify:async({candidate,other})=>({identity:other.identity,reply:{verification:candidate.title==='keep'?'confirmed':candidate.title==='drop'?'refuted':'unclear',probability:0.95,rationale:'fixture only, not model evidence',severity:'should-fix',origin:'introduced',triage:'agent-fixable'},usage:{total_tokens:0}})});
 assert.deepEqual(results.findings.map(x=>x.title),['keep']);assert.deepEqual(results.dropped,[2,3]);assert.equal(results.coverage.complete,true);
 assert.equal(read(join(out,'harness-state.json')).findings.length,3);
});
test('independence is a precondition; same model family refused',async()=>{
 const f=fixture();await assert.rejects(()=>applyHarness({bin:join(ar,'src/cli/main.mjs'),repo:f.dir,p:f.p,out:fresh(),candidates:[{identity:'a/x',family:'a',findings:[]},{identity:'a/y',family:'a',findings:[]}],verify:async()=>{throw Error('unexpected')} }),/different model families/);
});
test('provider uses bounded repo tools, rejects malformed response and false clean success',async()=>{
 const f=fixture();const requests=[];let mode='success';
 const server=createServer(async(req,res)=>{
   let raw='';for await(const c of req)raw+=c;requests.push(JSON.parse(raw));const isFirst=requests.at(-1).messages.length===2;const usage={prompt_tokens:30,completion_tokens:10};
   let payload={model:mode==='mismatch'?'unexpected':'fixture',usage,choices:[{finish_reason:'stop',message:{role:'assistant',content:'{"findings":[]}'}}]};
   if(mode==='success'&&isFirst)payload.choices=[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'r1',type:'function',function:{name:'read_file',arguments:JSON.stringify({file:'src/sample.js',revision:'head',start:1,end:1})}}]}}];
   if(mode==='bad')payload.choices[0].message.content='not-json';
   if(mode==='mismatch')payload.model='unexpected';
   if(mode==='truncated')payload.choices[0].finish_reason='length';
   if(mode==='no-usage')delete payload.usage;
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify(payload));
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));process.env.TEST_FIXTURE_URL='http://127.0.0.1:'+server.address().port;process.env.TEST_FIXTURE_KEY='fixture-only';
 const base={spec:{identity:'fixture/model',family:'fixture',model:'fixture',baseUrlEnv:'TEST_FIXTURE_URL',keyEnv:'TEST_FIXTURE_KEY'},repo:f.dir,p:f.p,diff:'fixture',role:'review',lens:'correctness',budget:{maxCalls:3,maxCompletionTokens:50,maxTotalTokens:200,maxPerCall:30,maxInputBytes:100000,timeoutMs:3000},transcript:[]};
 try{
   const val=await ask(base);assert.deepEqual(val.reply.findings,[]);assert.equal(val.usage.total_tokens,80);assert.match(requests[1].messages.at(-1).content,/export const x = 2/);
   mode='bad';await assert.rejects(()=>ask(base),/invalid final JSON/);
   mode='mismatch';await assert.rejects(()=>ask(base),/unexpected reported model/);
   mode='truncated';await assert.rejects(()=>ask(base),/incomplete model/);
   mode='no-usage';await assert.rejects(()=>ask(base),/omitted valid token usage/);
 }finally{server.close();delete process.env.TEST_FIXTURE_URL;delete process.env.TEST_FIXTURE_KEY;}
});
