import test from 'node:test';
import assert from 'node:assert/strict';
import { taskReport } from './web/task-report.mjs';

test('工作台按读者输出意见，使用本轮裁决并保留内部补证项', () => {
  const job = {
    name: '试稿', attempt: 2, pages: [{id: 'p', label: '背标'}], notes: ['仍缺资料'],
    checks: [
      {id:'amount',title:'净含量差异',state:'difference',quote:'10 g',reference:'配方 A2',pageId:'p'},
      {id:'arithmetic',title:'分装规格差异',state:'difference',requiresDecision:true},
      {id:'cert',title:'待查证书',state:'needs-evidence'},
      {id:'dismiss',title:'已排除的提醒',state:'difference'},
      {id:'ok',title:'正常项',state:'match'}
    ],
    decisions: [{attempt:1,checkId:'amount',decision:'dismissed'}, {attempt:2,checkId:'dismiss',decision:'dismissed'}]
  };
  const design = taskReport(job,'design');
  assert.match(design,/净含量差异.*有差异.*背标/s);
  assert.match(design,/配方 A2/);
  assert.doesNotMatch(design,/分装规格差异|待查证书|仍缺资料|已排除的提醒|正常项/);
  const internal = taskReport(job,'internal');
  assert.match(internal,/待查证书/);
  assert.match(internal,/分装规格差异/);
  assert.match(internal,/仍缺资料/);
  job.decisions.push({attempt:2,checkId:'arithmetic',decision:'accepted',note:'按核准规格修改'});
  assert.match(taskReport(job,'design'),/分装规格差异.*按核准规格修改/s);
});
