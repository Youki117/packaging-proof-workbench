import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewHandoff } from './agent.mjs';
import { buildJobChecks } from './job-checks.mjs';

const page = (id, ...texts) => ({ id, label: id, ocr: 'done',
  lines: texts.map((text, i) => ({ text, box: [.05, .05 + i * .08, .75, .035] })) });
const checks = (project, options) => Object.fromEntries(buildJobChecks(project, options).map(row => [row.id, row]));
const ingredient = { name: '果糖', cell: '配方!A12' };

test('net quantity arithmetic runs with unknown category and no formula', () => {
  const proof = page('p', '示例运动营养食品', '净含量：1210 克（4 克 × 30）');
  const result = checks({ category: 'auto', pages: [proof] });
  const quantity = result['quantity:p:1'];
  assert.equal(result.category.state, 'needs-evidence');
  assert.equal(quantity.state, 'difference');
  assert.equal(quantity.execution, 'done');
  assert.deepEqual(quantity.evidence, [{ pageId: 'p', box: proof.lines[1].box, quote: proof.lines[1].text }]);
  assert.match(quantity.reason, /1210 克.*4 克.*30.*120 克.*核实/);
});

test('quantity checks convert compatible units and keep separate packs independent', () => {
  const proof = page('p', '甲款 净含量：120 克（4 克 × 30） 乙款 净含量：0.25 kg（25 g/袋×10袋）',
    '尺寸 35×26.5×6 cm', '规格：5克（1毫升×5）', '净含量：30克（10克×1袋+20克×1袋）',
    '净含量：500 mL（0.25 L×2瓶）', '外箱装量：30袋', '净含量：0.3g（100mg×3）');
  const result = Object.values(checks({ category: 'auto', pages: [proof] })).filter(row=>row.id.startsWith('quantity:'));
  assert.deepEqual(result.map(row=>row.state), ['match', 'match', 'match', 'match']);
});

test('formula ingredient needs an independent term and its own traceable cell', () => {
  const run = (text, ingredients = [ingredient]) => checks({ category: 'food', pages: [page('p', text)],
    formula: { name: '配方.xlsx', ingredients } })['ingredient:果糖'];
  for (const text of ['配料表：低聚果糖、菊粉', '配料表：复合糖浆（果糖、葡萄糖）、菊粉']) {
    assert.equal(run(text).state, 'needs-evidence');
  }
  const exact = run('配料表：菊粉、果糖、葡萄糖');
  assert.equal(exact.state, 'match');
  assert.match(exact.quote, /菊粉、果糖、葡萄糖/);
  assert.equal(exact.reference, '配方.xlsx · 配方!A12');
  assert.equal(run('配料表：果糖、菊粉', [{ name: '果糖' }]).state, 'needs-evidence');
});

test('ordinary-food check requires contents, and a valid phone does not satisfy the address field', () => {
  const headings = page('p', '产品名称：示例固体饮料', '配料表：', '营养成分表', '生产日期：', '保质期：',
    '贮存条件：', '生产地址：', '联系电话：0571-12345678');
  const result = checks({ category: 'food', pages: [headings, page('q', '能量 108 kJ', '添加剂组成：赤藓糖醇')] });
  const handoff = reviewHandoff([headings, page('q', '能量 108 kJ', '添加剂组成：赤藓糖醇')], null, 1, 'food');
  const fields = handoff.find(group => group.title.startsWith('基础标识')).rows;
  for (const label of ['配料表', '营养成分表', '生产日期', '保质期', '贮存条件', '生产地址']) {
    assert.equal(result['field:' + label].state, 'needs-evidence', label);
    assert.equal(fields.find(field => field.title === label).state, 'pending', label);
  }
  assert.equal(result['field:联系方式'].state, 'match');
  assert.equal(fields.find(field => field.title === '联系方式').state, 'checked');
  const titleOnly = checks({ category: 'food', pages: [page('p', '联系方式：')] })['field:联系方式'];
  assert.equal(titleOnly.state, 'needs-evidence');
  assert.equal(titleOnly.quote, '联系方式：');
});

test('positive ingredient table continuation and nutrition energy row stay locatable', () => {
  const p = page('p', '产品名称：示例固体饮料', '配料表：', '果糖、菊粉', '营养成分表', '能量 108 kJ');
  p.lines[2].box[1] = .17;
  const result = checks({ category: 'food', pages: [p] });
  const rows = reviewHandoff([p], null, 1, 'food').find(group => group.title.startsWith('基础标识')).rows;
  assert.equal(result['field:配料表'].state, 'match');
  assert.match(result['field:配料表'].quote, /果糖、菊粉/);
  assert.equal(result['field:营养成分表'].state, 'match');
  assert.equal(rows.find(row => row.title === '配料表').state, 'checked');
  assert.equal(rows.find(row => row.title === '营养成分表').state, 'checked');
});

test('combined date field and separate table cells remain locatable, including units without values', () => {
  const p = page('p', '净含量：500mL(50mL×10) 生产日期/保质期至：见包装盒底部');
  const add = (text, x, y) => p.lines.push({ text, box: [x, y, .09, .025] });
  add('营养成分表', .3, .4);
  add('能量', .2, .46);
  add('1622千焦(kJ)', .31, .46);
  add('蛋白质', .2, .49);
  add('克(g)', .31, .49);
  add('脂肪', .2, .52);
  add('克(g)', .31, .52);
  const full = checks({ category: 'food', pages: [p] });
  assert.match(full['field:生产日期'].quote, /见包装盒底部/u);
  assert.equal(full['field:营养成分表'].state, 'match');
  assert.match(full['nutrition:report'].quote, /1622千焦/u);
  p.lines[3].text = '千焦(kJ)';
  const empty = checks({ category: 'auto', pages: [p] });
  assert.equal(empty['nutrition:values'].state, 'needs-review');
  assert.match(empty['nutrition:values'].quote, /千焦/u);
  assert.equal(empty['nutrition:report'], undefined);
});

test('unknown or conflicting categories do not apply ordinary-food or pet-specific checks', () => {
  for (const pages of [
    [page('p', '示例产品', '配料表：饼干粉、菊粉', '贮存条件：常温')],
    [page('p', '宠物益生菌', '产品名称：示例固体饮料')],
    [page('p', '品名：示例运动营养食品', '食品生产许可证编号：SC10637010000001')]
  ]) {
    const result = checks({ category: 'auto', pages });
    assert.equal(result.category.state, 'needs-evidence');
    assert.ok(Object.keys(result).every(id => id === 'category' || id.startsWith('page:')));
    assert.equal(reviewHandoff(pages, null, 1)[0].title, '审查品类');
  }
  assert.equal(checks({ category: 'auto', pages: [page('p', '宠物益生菌', '原料组成：酸奶粉')] }).category.state, 'match');
  const food = checks({ category: 'auto', pages: [page('p', '示例固体饮料（菊粉味）')] });
  assert.ok(food['field:配料表']);
});

test('a visible product-name heading with unreadable contents yields one localized review', () => {
  const p = page('p', '示例固体饮料', '产品名', '配料：葡萄糖');
  const result = checks({ category: 'food', pages: [p] });
  assert.equal(result['field:产品名称'].state, 'needs-review');
  assert.equal(result['field:产品名称'].quote, '产品名');
  assert.equal(result['field:产品名称'].pageId, 'p');
  assert.equal(result['name:across-proof'], undefined);
});

test('a confirmed printed typo replaces the overlapping OCR-only name candidate', () => {
  const p = page('p', '清凉薄荷固体饮料', '产品名称：清凉簿荷固体饮料');
  p.lines[1].words = [
    { text: '产品名称：', box: [.05, .13, .25, .035] },
    { text: '清凉簿荷固体饮料', box: [.3, .13, .5, .035] }
  ];
  const issue = { id: 'typo', pageId: 'p', box: p.lines[1].box, quote: '清凉簿荷固体饮料', type: 'copy',
    glyphVerified: true, title: '原图复读 · 核对文字', reason: '原图印为清凉簿荷固体饮料' };
  const result = checks({ category: 'food', pages: [p], issues: [issue] });
  assert.equal(result['name:across-proof'], undefined);
  assert.equal(result['issue:typo'].state, 'needs-review');
});

test('revision with the same formula reference but changed source value remains open', () => {
  const formula = { name: '配方.xlsx', rows: [{ name: '枯草芽孢杆菌', cell: '配方!F12', perGram: 7e9 }] };
  const prior = { category: 'pet', pages: [page('旧稿', '宠物益生菌', '添加剂组成：枯草芽孢杆菌(7×10⁸CFU/g)')], formula };
  const current = { ...prior, pages: [page('本稿', '宠物益生菌', '添加剂组成：枯草芽孢杆菌(7×10⁹CFU/g)')] };
  const previous = { checks: buildJobChecks(prior), attempt: 1 };
  const id = 'cfu:枯草芽孢杆菌';
  const unchanged = checks(current, { previous })[id];
  assert.equal(unchanged.state, 'match');
  assert.equal(unchanged.revisionState, 'match');
  assert.equal(unchanged.priorEvidence.pageId, '旧稿');
  assert.equal(unchanged.priorEvidence.reference, '配方.xlsx · 配方!F12');
  assert.match(unchanged.priorEvidence.quote, /7×10⁸/);
  assert.equal(unchanged.pageId, '本稿');

  const replaced = { ...prior, formula: { ...formula, rows: [{ ...formula.rows[0], perGram: 7e8 }] } };
  const updated = checks(replaced, { previous })[id];
  assert.equal(updated.state, 'needs-review');
  assert.equal(updated.revisionState, 'needs-review');
  assert.equal(updated.reference, '配方.xlsx · 配方!F12');
  assert.equal(updated.priorEvidence.reference, '配方.xlsx · 配方!F12');
  const retained = checks(current, { previous: { ...previous, decisions: [{ checkId: id,
    attempt: 1, decision: 'accepted', note: '核验适用的配方版本' }] } });
  assert.equal(retained[id].state, 'needs-review');
  assert.equal(retained[id].priorDecision.note, '核验适用的配方版本');
  assert.equal(retained['revision:' + id], undefined);
});

test('revision merges matching unresolved checks and carries only outstanding unmatched findings', () => {
  const issue = (id, pageId, quote) => ({ id, pageId, quote, title: '核对文字', source: 'agent', status: 'pending', box: [.1, .4, .3, .04] });
  const prior = { id: 'v1', category: 'food', pages: [page('p', '保质期：')], issues: [
    issue('at-left', 'p', '同一问题'), issue('old-only', 'p', '未解决的原问题'), issue('remove', 'p', '已排除的问题')
  ] };
  const previous = { id: 'v1', attempt: 1, checks: buildJobChecks(prior), decisions: [
    { issueId: 'at-left', attempt: 1, decision: 'accepted', note: '应按审核意见修改此句' },
    { issueId: 'remove', attempt: 1, decision: 'dismissed', note: '已复核' }
  ] };
  const current = { id: 'v2', category: 'food', pages: [page('q', '保质期：')], issues: [issue('at-right', 'q', '同一问题')] };
  const result = checks(current, { previous });
  assert.equal(result['field:保质期'].state, 'needs-evidence');
  assert.equal(result['field:保质期'].revisionState, 'needs-review');
  assert.equal(result['revision:field:保质期'], undefined);
  assert.equal(result['issue:at-right'].previousCheckId, 'issue:at-left');
  assert.equal(result['issue:at-right'].priorEvidence.jobId, 'v1');
  assert.equal(result['issue:at-right'].priorEvidence.reason, '应按审核意见修改此句');
  assert.equal(result['revision:issue:at-left'], undefined);
  assert.equal(result['revision:issue:remove'], undefined);
  assert.equal(result['revision:issue:old-only'].state, 'needs-review');

  const theThird = checks({ ...current, id: 'v3', issues: [issue('at-top', 'q', '同一问题')] },
    { previous: { id: 'v2', attempt: 1, checks: Object.values(result) } });
  assert.equal(theThird['issue:at-top'].priorEvidence.jobId, 'v1');
  assert.equal(theThird['issue:at-top'].priorDecision.note, '应按审核意见修改此句');
  assert.equal(theThird['revision:issue:old-only'].priorEvidence.jobId, 'v1');
});
