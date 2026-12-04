import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';
import { createExperienceService } from './experience-service.mjs';
import { applyExperiences } from './experience-rules.mjs';

const input = {
  fields: { scope:'演示厂普通食品单行配料栏',trigger:'配料表出现两种近似名称',action:'核对是否漏列果糖',basis:'演示批准稿 v3 配料明细第八行',exceptions:'复合配料另行核对' },
  scope:{category:'food',site:'演示厂',product:'包装 A'}, rule:{type:'whole-term',field:'配料表',expected:'果糖',pageLabel:'背面'},
  context:{jobId:'job-42',checkId:'check-8',quote:'配料表：低聚果糖、菊粉',box:[.1,.1,.5,.1],humanDecision:'accepted',humanNote:'原稿缺少独立果糖'},
  examples:[{expected:'difference',text:'配料表：低聚果糖、菊粉'},{expected:'match',text:'配料表：果糖、菊粉'},{expected:'needs-evidence',text:'配料表：'}]
};
const line = text => ({ text, box:[.1,.1,.8,.07] });
const project = { category:'food', pages:[{id:'p1',label:'背面',ocr:'done',lines:[line('配料表：低聚果糖、菊粉')]}] };

async function local(t) {
  const dir = await mkdtemp(join(tmpdir(),'packaging-experience-test-'));
  const service = createExperienceService({ dataDir:dir });
  const server = createServer((req,res) => {
    void service.handle(req,res,new URL(req.url,`http://${req.headers.host}`)).then(ok => { if(!ok) { res.statusCode=404; res.end(); } });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/experiences`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    service.close();
    await rm(dir,{recursive:true,force:true});
  });
  async function post(suffix,body, expected = 200) {
    const res = await fetch(base+suffix,{method:'POST',headers:{'Content-Type':'application/json',Origin:new URL(base).origin},body:JSON.stringify(body)});
    const payload = await res.json();
    assert.equal(res.status,expected,JSON.stringify(payload));
    return payload;
  }
  return {service,post,base};
}

test('scoped experience runs on a new manuscript only after three replays and named publication, then rolls back', async t => {
  const {service,post,base} = await local(t);
  const {card} = await post('',input,201);
  const route = '/' + card.id + '/';
  assert.deepEqual(await service.listPublished(),[]);
  await post(route+'publish',{version:1,reviewer:'甲'},409);
  const validation = (await post(route+'validate',{version:1})).validation;
  assert.equal(validation.passed,true);
  assert.deepEqual(validation.cases.map(c=>c.actual),['difference','match','needs-evidence']);
  await post(route+'publish',{version:1,reviewer:'甲'});
  const [v] = await service.listPublished();
  const [first] = applyExperiences(project,[v],input.scope);
  assert.equal(first.state,'difference');
  assert.equal(first.quote,input.context.quote);
  assert.equal(first.ruleVersion,card.id+'@1');
  assert.equal(applyExperiences(project,[v],{site:'其他厂'})[0].state,'not-applicable');
  assert.equal(applyExperiences(project,[v],{})[0].state,'needs-evidence');
  assert.equal(applyExperiences({ ...project,pages:[{ ...project.pages[0],lines:[line('配料表：果糖、菊粉')]}]},[v],input.scope)[0].state,'match');
  assert.equal(applyExperiences({ ...project,pages:[{ ...project.pages[0],lines:[line('配料表：复配制剂（果糖）')]}]},[v],input.scope)[0].state,'needs-review');
  const update = {...input,id:card.id,baseVersion:1,rule:{...input.rule,type:'fixed-text',field:'贮存方式',expected:'置阴凉干燥处'},
    examples:[{expected:'difference',text:'贮存方式：常温'},{expected:'match',text:'贮存方式：置阴凉干燥处'},{expected:'needs-evidence',text:'贮存方式：'}]};
  await post('',update,201);
  await post('',update,409);
  assert.equal((await service.listPublished())[0].version,1);
  await post(route+'validate',{version:2});
  await post(route+'publish',{version:2,reviewer:'乙'});
  assert.equal((await service.listPublished())[0].version,2);
  await post(route+'rollback',{version:2,reviewer:'乙'});
  assert.equal((await service.listPublished())[0].version,1);
  service.close();
  assert.deepEqual((await service.listPublished())[0].context,input.context);
  await post(route+'rollback',{version:1,reviewer:'乙'});
  assert.deepEqual(await service.listPublished(),[]);
  const {cards} = await (await fetch(base)).json();
  assert.equal(cards[0].events.length,4);
  assert.equal(cards[0].versions.length,2);
});

test('incorrect examples, unimplemented prose, missing source or missing formula never pass publication',async t => {
  const {service,post} = await local(t);
  for (const variant of [
    {...input,examples:[{expected:'match',text:'配料表：低聚果糖、菊粉'},...input.examples.slice(1)]},
    {...input,examples:[{expected:'difference',text:'配料表：果糖、菊粉、食盐'},...input.examples.slice(1)]},
    {...input,rule:{type:'draft'}},
    {...input,fields:{...input.fields,basis:'待补证'}},
    {...input,rule:{...input.rule, requireFormula:true}}
  ]) {
    const {card} = await post('',variant,201);
    const path = '/'+card.id+'/';
    assert.equal((await post(path+'validate',{version:1})).validation.passed,false);
    await post(path+'publish',{version:1,reviewer:'甲'},409);
  }
  assert.deepEqual(await service.listPublished(),[]);
});

test('real two-sheet XLSX template skips 50 blanks and examples and imports a repeated row once as a draft', async t => {
  const {post,service,base} = await local(t);
  const original = await readFile(new URL('./包装审查经验登记模板.xlsx',import.meta.url));
  assert.deepEqual(Buffer.from(await (await fetch(base+'/template')).arrayBuffer()),original);
  const file = bytes => ({ filename:'登记.xlsx',base64:bytes.toString('base64') });
  assert.equal((await post('/import',file(original))).rows,0);
  const zip = await JSZip.loadAsync(original);
  const path = 'xl/worksheets/sheet1.xml';
  const xml = await zip.file(path).async('string');
  const cells = ['普通食品','企业名更新','请更换','批准稿 v2','其他工厂除外','文字检查','A 稿背标红圈'].map((text,i)=>
    `<x:c r="${String.fromCharCode(65+i)}6" t="inlineStr"><x:is><x:t>${text}</x:t></x:is></x:c>`).join('');
  zip.file(path,xml.replace(/<x:row\b[^>]*\br="6"[^>]*>[\s\S]*?<\/x:row>/u,'<x:row r="6">'+cells+'</x:row>'));
  const workbook = file(await zip.generateAsync({type:'nodebuffer'}));
  const [a,b] = await Promise.all([post('/import',workbook),post('/import',workbook)]);
  assert.equal(a.rows,1);
  assert.equal(a.created.length+b.created.length,1);
  assert.equal(a.duplicates+b.duplicates,1);
  const {cards} = await (await fetch(base)).json();
  assert.equal(cards[0].versions[0].context.location,'A 稿背标红圈');
  assert.equal(cards[0].versions[0].fields.basis,'批准稿 v2');
  assert.deepEqual(await service.listPublished(),[]);
});
