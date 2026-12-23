import {readdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {read,requireThat,cmd,write} from './common.mjs';
const run=resolve(process.argv[2]??'');const bench=resolve(process.argv[3]??'');const provider=process.argv[4],model=process.argv[5];
const matrix=['controlled-A','controlled-B','pair-raw','pair-verified'];
const cov=read(join(run,'coverage.json')),plan=read(join(run,'run.json'));
requireThat(cov.scoreable===true&&cov.completed===plan.tasks.length&&cov.failed===0,'run incomplete; score forbidden to prevent survivor bias');
requireThat(cmd('git',['-C',bench,'rev-parse','HEAD']).stdout.trim()==='64281f31df0863f584544d481463d9efe14d8dfb','ReviewBench judge revision mismatch');
for(const arm of matrix){
 const dir=join(run,'findings',arm);const files=readdirSync(dir).filter(x=>x.endsWith('.json')).sort();
 requireThat(JSON.stringify(files)===JSON.stringify(plan.tasks.map(k=>k+'.json').sort()),'finding count/task mismatch for '+arm);
 for(const file of files){const f=read(join(dir,file));requireThat(f.agent===arm&&Array.isArray(f.findings),'invalid findings file '+file);}
}
requireThat(provider&&model,'explicit judge provider and model required');
console.log('Coverage checks passed. Run each official judge command separately, with the same judge model; no scoring has run yet.');
for(const arm of matrix){
 console.log(JSON.stringify(['npm','--prefix',bench,'run','judge','--','--candidate',join(run,'findings',arm),'--provider',provider,'--model',model,'--output',join(run,'scores',arm+'.json'),'--concurrency','1']));
}
