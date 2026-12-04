import { readFile, writeFile } from 'node:fs/promises';

// Score saved runs without sending the artwork or calling the model again.
const [casesPath, outputPath, port = '8781'] = process.argv.slice(2);
if (!casesPath || !outputPath || !/^\d+$/.test(port)) throw Error('用法：node eval/score-jobs.mjs <cases.json> <输出.json> [端口]');
const cases = JSON.parse((await readFile(casesPath, 'utf8')).replace(/^\uFEFF/, ''));
async function get(route) {
  const res = await fetch('http://127.0.0.1:' + port + route);
  if (!res.ok) throw Error('读取任务失败 ' + res.status);
  return res.json();
}
function matches(expected, issue) {
  const contains = (pattern, value) => !pattern || new RegExp(pattern,'iu').test((value ?? '').normalize('NFKC'));
  return contains(expected.quote,issue.quote) && contains(expected.title,issue.title) && contains(expected.reason,issue.reason)
    && (!expected.source || issue.source===expected.source)
    && (!expected.maxWidth || issue.boxes?.length && issue.boxes.every(([x,y,w,h]) =>
      x>=0 && y>=0 && w>0 && h>0 && x+w<=1.0001 && y+h<=1.0001 && w<=expected.maxWidth));
}
const {jobs} = await get('/api/jobs');
const details = await Promise.all(jobs.map(async j => (await get('/api/jobs/'+j.id)).job));
const records = [];
for (const sample of cases) {
  const job = details.filter(j=>j.materials.proofs.some(p=>p.name===sample.proof) && j.materials.formula?.name===sample.formula)
    .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!job || ['queued','running'].includes(job.status)) throw Error(sample.id+' 尚无本轮最终结果');
  const issues = job.issues.filter(i=>i.status!=='dismissed' && job.pages.some(p=>p.id===i.pageId && p.label===sample.proof));
  const judge = expected => ({name:expected.name, hits:issues.filter(i=>matches(expected,i)).map(i=>({title:i.title,quote:i.quote,reason:i.reason}))});
  records.push({caseId:sample.id,jobId:job.id,attempt:job.attempt,status:job.status,error:job.error,required:sample.required.map(judge),forbidden:sample.forbidden.map(judge)});
}
const required=records.flatMap(r=>r.required), forbidden=records.flatMap(r=>r.forbidden);
const summary={required:required.length,hit:required.filter(r=>r.hits.length).length,forbidden:forbidden.length,
  falseAlerts:forbidden.reduce((n,r)=>n+r.hits.length,0),failedJobs:records.filter(r=>r.status==='failed').length};
await writeFile(outputPath,JSON.stringify({summary,records},null,2)+'\n','utf8');
console.log(JSON.stringify(summary));
if(summary.hit!==summary.required || summary.falseAlerts || summary.failedJobs) process.exitCode=1;
