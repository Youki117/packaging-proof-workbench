export const fieldLabels = {
  scope: '适用范围', trigger: '触发条件', action: '判断与动作', basis: '依据或出处', exceptions: '例外和正确反例'
};

const tidy = value => String(value ?? '').normalize('NFC').trim();
const splitNames = text => text.split(/[、，,；;]/u).map(tidy);
const validBox = box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
  && box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.001 && box[1] + box[3] <= 1.001;

function checkExperience(project, experience, context) {
  const { id, version, fields, scope, rule } = experience;
  const title = rule.type === 'whole-term' ? `${rule.field}是否单独列出「${rule.expected}」` : `${rule.field}是否使用「${rule.expected}」`;
  const check = { id: `experience:${id}`, title, reference: fields.basis, ruleVersion: `${id}@${version}` };
  const result = (state, reason, evidence = {}) => ({ ...check, state, reason, ...evidence });
  const dimensions = [
    ['品类', scope.category === 'all' ? '' : scope.category, project.reviewCategory || project.category],
    ['工厂', scope.site, context.site || project.site], ['产品', scope.product, context.product || project.product]
  ];
  const missing = [];
  for (const [label, required, actual] of dimensions) {
    if (!required) continue;
    if (!tidy(actual) || (label === '品类' && !['food', 'pet'].includes(actual))) missing.push(label);
    else if (tidy(actual) !== required) return result('not-applicable', `${label}超出本经验的生效范围。`);
  }
  if (missing.length) return result('needs-evidence', `请确认本稿的${missing.join('、')}后再选择适用经验。`);
  if (rule.requireFormula) {
    const entries = project.formula?.ingredients;
    const row = Array.isArray(entries) && entries.find(item => tidy(item.name) === rule.expected && tidy(item.cell));
    if (!row || !tidy(project.formula?.name)) return result('needs-evidence', `请提供本稿已核实的配方及「${rule.expected}」对应的原始行。`);
    check.reference += ` · ${project.formula.name} ${row.cell}`;
  }
  const pages = (project.pages ?? []).filter(page => !rule.pageLabel || [page.label, page.face].some(value => tidy(value) === rule.pageLabel));
  if (!pages.length || pages.some(page => page.ocr !== 'done' || !page.lines?.length)) {
    return result('needs-evidence', `请补充${rule.pageLabel || '适用版面'}的可识别原稿。`);
  }
  const candidates = [];
  for (const page of pages) {
    for (const line of page.lines) {
      const text = tidy(line.text);
      const parts = /^([^：:]+)[：:]\s*(.*)$/u.exec(text);
      if (tidy(parts?.[1] ?? text) === rule.field) candidates.push({ line, page, value: tidy(parts?.[2]) });
    }
  }
  if (candidates.length !== 1) {
    return result('needs-evidence', candidates.length ? '同名字段出现多次，请确认具体版面及位置。' : `未定位到独立的「${rule.field}」栏，请补充清晰局部。`);
  }
  const { line, page, value } = candidates[0];
  const evidence = { pageId: page.id, quote: line.text, ...(validBox(line.box) && { box: line.box }) };
  if (!value || !validBox(line.box) || /[□�…]|\.\.\./u.test(value) || /[、，,；;]$/u.test(value)) {
    return result('needs-evidence', '字段内容或位置不完整，请补充可定位的完整单行。', evidence);
  }
  if (rule.type === 'whole-term' && /[()（）【】[\]]/u.test(value)) return result('needs-review', '该栏涉及嵌套或分组名称，请核对成分层级。', evidence);
  const matched = rule.type === 'whole-term' ? splitNames(value.replace(/[。.]$/u, '')).includes(rule.expected) : value === rule.expected;
  return matched ? result('match', `原稿该栏与这条经验约定的${rule.type === 'whole-term' ? '独立名称' : '逐字写法'}相符。`, evidence)
    : result('difference', `原稿该栏读为「${value}」。${fields.action}`, evidence);
}

export function applyExperiences(project, experiences = [], context = {}) {
  return experiences.filter(item => ['whole-term', 'fixed-text'].includes(item.rule?.type))
    .map(item => checkExperience(project, item, context));
}

export function replayExperience(experience) {
  const errors = [];
  if (!['whole-term', 'fixed-text'].includes(experience.rule.type)) errors.push('此经验尚未选择可执行检查。');
  if (!experience.rule.field || !experience.rule.expected) errors.push('请填写字段标题和应有的独立名称或固定文字。');
  if (Object.keys(fieldLabels).some(key => !experience.fields[key])) errors.push('请补齐经验登记的五栏。');
  if (/待补证|来源暂缺|待提供/u.test(experience.fields.basis)) errors.push('请先核实并填写可追溯的依据。');
  const expectedStates = ['difference', 'match', 'needs-evidence'];
  if (expectedStates.some(state => !experience.examples.some(item => item.expected === state))) errors.push('需提供应命中、应放过、缺证三类样例。');
  const hasDuplicate = new Set(experience.examples.map(item => JSON.stringify([item.text, item.pageLabel, item.formulaTerm]))).size < experience.examples.length;
  if (hasDuplicate) errors.push('三类样例必须使用可区分的输入。');
  if (errors.length) return { passed: false, errors, cases: [] };
  const cases = experience.examples.map(example => {
    const lines = example.text.split('\n').filter(text => text.trim()).map((text, i) => ({ text, box: [.05, .05 + i * .05, .8, .035] }));
    const project = {
      category: experience.scope.category === 'all' ? 'food' : experience.scope.category,
      pages: [{ id: 'replay', label: example.pageLabel || experience.rule.pageLabel || '原稿', ocr: lines.length ? 'done' : 'blank', lines }],
      formula: example.formulaTerm ? { name: '样例配方', ingredients: [{ name: example.formulaTerm, cell: '明细!A1' }] } : null
    };
    const [actual] = applyExperiences(project, [experience], experience.scope);
    return { expected: example.expected, actual: actual.state, passed: actual.state === example.expected, reason: actual.reason };
  });
  return { passed: cases.every(item => item.passed), errors, cases };
}
