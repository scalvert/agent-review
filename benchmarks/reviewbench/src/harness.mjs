import {join} from 'node:path';
import {mkdirSync,readFileSync} from 'node:fs';
import {cmd,read,write,requireThat,validFinding,normalize,message,key} from './common.mjs';
export function cli({bin,repo,state,p}) {
  return (args,{actor='agent:benchmark',input,allowFailure=false}={}) => {
    const r=cmd('node',[bin,...args,'--repo',p.nwo,'--key',String(p.pr_number),'--cwd',repo,'--state',state,'--json','--actor',actor],{stdin:input,allowFailure:true});
    let parsed;try{parsed=JSON.parse(r.status===0?r.stdout:r.stderr);}catch{throw Error('CLI did not return JSON: '+(r.stderr||r.stdout).slice(0,800))}
    if(r.status!==0&&!allowFailure)throw Error('harness refused: '+JSON.stringify(parsed.error??parsed));
    return {status:r.status,parsed};
  };
}
export const harnessFinding=f=>({title:f.title,file:f.file,line:f.start_line,precondition:f.precondition,scenario:f.scenario,evidence:f.evidence});
const recordKinds=[['finding-verification','verification'],['finding-severity','severity'],['finding-origin','origin'],['finding-triage','triage']];
export async function applyHarness({bin,repo,p,out,candidates,verify}){
  requireThat(candidates.length===2&&candidates[0].family!==candidates[1].family,'two genuinely different model families required');
  const r=cli({bin,repo,state:join(out,'ledger'),p});
  const s=r(['review','start','--target',p.base,'--head',p.head]).parsed;
  const slots=s.next.action?.slots??[];
  requireThat(slots.length===2&&slots.every(x=>x.lens==='correctness'),'incompatible target policy: expected two correctness slots; do not override it');
  const byCandidate=new Map();let n=0;
  for(let i=0;i<candidates.length;i++){
    const c=candidates[i];c.findings.forEach(f=>validFinding(f,repo,p));
    for(const f of c.findings)byCandidate.set(++n,{f,author:c});
    r(['review','run','--slot',slots[i].slot,'--status','ok','--model',c.identity,'--family',c.family,'--runner','benchmark-provider','--findings','-','--head',p.head],{input:JSON.stringify(c.findings.map(harnessFinding))});
  }
  r(['review','advance']);
  // Only exact duplicates, same evidence and location; never collapse vaguely similar claims.
  const unique=new Map();
  for(const [candidate,{f}] of byCandidate){const k=JSON.stringify([f.file,f.start_line,f.end_line,f.title,f.precondition,f.scenario,f.evidence]);if(unique.has(k))r(['review','merge','--into',String(unique.get(k)),'--duplicates',String(candidate)]);else unique.set(k,candidate);}
  const usage=[];
  for(const candidate of unique.values()){
    const {f,author}=byCandidate.get(candidate),other=candidates.find(c=>c.family!==author.family);
    const val=await verify({candidate:f,author,other,n:candidate});
    requireThat(val.identity===other.identity,'verifier model identity mismatch');
    const d=val.reply;
    usage.push(val.usage);
    for(const [kind,k] of recordKinds){
      // The report engine needs judgments on confirmed findings; extra ratings for
      // refuted/unclear findings are valid evidence, not a claim of confirmation.
      const rr=r(['review','decide','--candidate',String(candidate),'--kind',kind,'--label',d[k],'--probability',String(d.probability),'--rationale-file','-','--verifier-model',other.identity,'--verifier-family',other.family,'--head',p.head],{input:d.rationale,allowFailure:true});
      requireThat(rr.status===0,'harness refused decision: '+JSON.stringify(rr.parsed));
    }
  }
  const next=r(['review','next']).parsed;requireThat(next.action?.do==='report','workflow not ready to report: '+JSON.stringify(next));
  r(['review','report']);const snapshot=r(['review','status']).parsed;
  const round=snapshot.rounds[String(snapshot.round)],report=round?.report;
  requireThat(report?.coverage?.complete===true,'review coverage incomplete');
  write(join(out,'harness-state.json'),snapshot);
  const kept=new Set(report.findings.map(x=>x.n)), issueMap=new Map(snapshot.findings.filter(f=>f.round===snapshot.round&&kept.has(f.number)).map(f=>[f.number,f]));
  // Read report membership from the authoritative state; recover end_line from
  // original validated candidate (agent-review stores a point, not a span).
  const final=[];
  for(const [number,f] of issueMap){const orig=byCandidate.get(f.candidate)?.f;requireThat(orig&&orig.file===f.file&&orig.start_line===f.line,'report provenance mismatch');final.push({...orig,number,section:report.findings.find(x=>x.n===number).section});}
  return {findings:final,dropped:report.dropped,disputed:report.disputed,usage,coverage:report.coverage,humanPending:r(['review','next']).parsed.human};
}
