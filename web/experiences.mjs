import { fieldLabels } from '../experience-rules.mjs';
import { decisions } from './task-report.mjs';
import { blobToDataUrl, make } from './utils.mjs';

const sampleStates = { difference: '应命中差异', match: '应当放过', 'needs-evidence': '应当补证' };
const fieldHints = { scope: '哪类产品、哪个工厂或哪个版面适用？', trigger: '遇到哪种情况需要检查？', action: '应作何判定、采取什么动作？',
  basis: '文件名称、版本及页码／行号。来源暂缺可写待补证。', exceptions: '哪些相似情况应当放过，或需要另一种核实？' };

async function call(path = '', method = 'GET', body) {
  const response = await fetch('/api/experiences' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Review-Client': 'workbench' },
    ...(body !== undefined && { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '操作失败，请稍后重试。');
  return result;
}

function button(text, handler, primary = false) {
  const node = make('button', text, primary ? 'primary' : undefined);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

function field(parent, label, value, { tag = 'input', choices, hint } = {}) {
  const wrapper = make('label', undefined, 'exp-field');
  const input = make(choices ? 'select' : tag);
  if (choices) for (const [code, name] of Object.entries(choices)) input.add(new Option(name, code));
  input.value = value || '';
  wrapper.append(make('span', label), input);
  if (hint) wrapper.append(make('small', hint));
  parent.append(wrapper);
  return input;
}

function details(parent, title, open = false) {
  const group = make('details');
  group.open = open;
  group.append(make('summary', title));
  const contents = make('div', undefined, 'exp-details');
  group.append(contents);
  parent.append(group);
  return contents;
}

export async function mountExperiences(container, { seed, onChange } = {}) {
  const layout = make('section', undefined, 'exp-workspace');
  const toolbar = make('div', undefined, 'exp-toolbar');
  const nav = make('aside', undefined, 'exp-cards');
  const editor = make('section', undefined, 'exp-editor');
  const main = make('div', undefined, 'exp-columns');
  const status = make('p', undefined, 'exp-status');
  status.setAttribute('role', 'status');
  nav.setAttribute('aria-label', '已登记经验');
  editor.setAttribute('aria-label', '经验内容');
  main.append(nav, editor);
  layout.append(toolbar, status, main);
  container.replaceChildren(layout);
  let cards = [], selected = null, initial = seed, busy = false, dirty = false;
  function mayLeave() { return !dirty || window.confirm('离开会丢弃本次尚未保存的修改，继续吗？'); }
  function notify(text, failure = false) {
    status.textContent = text;
    status.classList.toggle('exp-error', failure);
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    layout.inert = true;
    try { await fn(); } catch (err) { notify(err.message, true); } finally { busy = false; layout.inert = false; }
  }
  function select(id, data) {
    selected = id;
    initial = data;
    dirty = false;
    render();
  }
  async function refresh() {
    cards = (await call()).cards;
    render();
  }
  const create = button('新建经验', () => { if (mayLeave()) { select(null); notify(''); } }, true);
  const template = make('a', '下载登记模板');
  template.href = '/api/experiences/template';
  const upload = make('input');
  upload.type = 'file';
  upload.accept = '.xlsx';
  upload.hidden = true;
  upload.setAttribute('aria-label', '选择已填写的经验登记表');
  const importButton = button('导入登记表', () => { if (mayLeave()) upload.click(); });
  upload.addEventListener('change', () => {
    const file = upload.files[0];
    upload.value = '';
    if (!file) return;
    void run(async () => {
      if (file.size > 5 * 1024 * 1024) throw Error('登记模板请控制在 5 MB 以内。');
      const base64 = (await blobToDataUrl(file)).split(',')[1];
      const result = await call('/import','POST',{ filename: file.name, base64 });
      if (result.created.length) { selected = result.created[0]; initial = null; dirty = false; await refresh(); }
      notify(`读取 ${result.rows} 条，新增 ${result.created.length} 张草稿，跳过重复 ${result.duplicates} 条。`);
      if (result.created.length) onChange?.();
    });
  });
  toolbar.append(create, importButton, template, upload);

  function render() {
    nav.replaceChildren(make('h3', `已登记经验 · ${cards.length}`));
    for (const card of cards) {
      const latest = card.versions.at(-1);
      const pick = button('', () => { if (selected !== card.id && mayLeave()) { select(card.id); notify(''); } });
      pick.setAttribute('aria-pressed', String(selected === card.id));
      pick.append(make('strong', latest.fields.trigger || latest.fields.action || latest.fields.scope || '待完善的经验'),
        make('small', card.activeVersion ? `已生效 v${card.activeVersion}${card.activeVersion !== latest.version ? ' · 有新草稿' : ''}` : `草稿 v${latest.version}`));
      nav.append(pick);
    }
    if (!cards.length) nav.append(make('p', '还没有登记经验。'));
    const card = cards.find(item => item.id === selected);
    const record = card?.versions.at(-1) || initial || {};
    const context = record.context || {};
    editor.replaceChildren(make('h3', card ? '编辑经验' : '登记经验'));
    if (Object.keys(context).length) {
      const from = details(editor, '原始批注与来源', true);
      const decision = Object.hasOwn(decisions, context.humanDecision) ? decisions[context.humanDecision] : context.humanDecision;
      const evidenceRows = [['稿件', context.jobId || context.projectId],['版面与位置', [context.pageLabel,context.location].filter(Boolean).join(' · ')],
        ['问题',context.issueId || context.checkId],['引用原文',context.quote],['机器建议',context.originalSuggestion],['人工判断',decision],['原处理意见',context.humanNote],
        ['来源',context.source],['经验类型',context.type],['原稿位置',Array.isArray(context.box) ? context.box.map(n => Math.round(n * 100) + '%').join(' / ') : '']];
      for (const [label,value] of evidenceRows) if (value) from.append(make('p', `${label} · ${value}`));
    }
    const inputs = {};
    for (const [key,label] of Object.entries(fieldLabels)) inputs[key] = field(editor,label, record.fields?.[key], { tag: 'textarea', hint: fieldHints[key] });
    const config = details(editor, '配置自动检查', record.rule?.type && record.rule.type !== 'draft');
    const category = field(config,'生效品类',record.scope?.category || 'all', { choices: { all:'所有品类',food:'普通食品',pet:'宠物饲料' } });
    const site = field(config,'工厂',record.scope?.site,{hint:'精确匹配稿件工厂，留空表示不限。'});
    const product = field(config,'产品',record.scope?.product,{hint:'精确匹配稿件产品，留空表示不限。'});
    const method = field(config,'检查方式',record.rule?.type || 'draft',{ choices: { draft:'仅保存经验草稿', 'whole-term':'核对独立名称', 'fixed-text':'逐字核对固定文字' } });
    const heading = field(config,'字段标题',record.rule?.field,{hint:'填写印在包装上的完整字段标题，例如“配料表”。仅用于标题和内容同处一行的字段。'});
    const expectedText = field(config,'应有的名称或文字',record.rule?.expected);
    const pageName = field(config,'限定版面',record.rule?.pageLabel,{hint:'与稿件的版面名或已标记包装面精确匹配，留空检查所有版面。'});
    const requiresFormula = field(config,'配方证据',record.rule?.requireFormula ? 'yes' : 'no',{choices: {no:'依据经验卡所引资料',yes:'同时要求已关联配方有该独立名称及原行'}});
    const replay = details(editor, '验证样例', Boolean(record.examples?.length));
    replay.append(make('p','分别粘贴实际 OCR 的“字段标题：内容”。缺证样例可留空，或只填字段标题。'));
    const samples = [];
    const definitions = [...Object.keys(sampleStates).map(state => record.examples?.find(v => v.expected === state) || { expected: state }),
      ...(record.examples || []).filter((v, i, arr) => arr.findIndex(item => item.expected === v.expected) !== i)];
    for (const item of definitions) {
      const group = make('fieldset');
      group.append(make('legend',sampleStates[item.expected]));
      replay.append(group);
      samples.push({ expected:item.expected, text:field(group,'原稿识别文字',item.text,{tag:'textarea'}),
        pageLabel:field(group,'样例版面（选填）',item.pageLabel),formulaTerm:field(group,'样例配方独立名称（选填）',item.formulaTerm) });
    }
    function payload() {
      return { ...(card && {id:card.id,baseVersion:record.version}), fields: Object.fromEntries(Object.entries(inputs).map(([k,v]) => [k,v.value])),
        scope:{category:category.value,site:site.value,product:product.value}, rule:{type:method.value,field:heading.value,expected:expectedText.value,
          pageLabel:pageName.value,requireFormula:requiresFormula.value === 'yes'}, examples:samples.map(s => ({expected:s.expected,text:s.text.value,
          pageLabel:s.pageLabel.value,formulaTerm:s.formulaTerm.value})), context };
    }
    const actions = make('div',undefined,'exp-actions');
    const save = button('保存草稿', () => void run(async () => {
      const result = await call('', 'POST', payload());
      selected = result.card.id; initial = null; dirty = false;
      await refresh(); notify(`已保存草稿 v${result.card.versions.at(-1).version}。`); onChange?.();
    }), true);
    actions.append(save);
    editor.append(actions);
    editor.oninput = () => { dirty = true; };
    if (!card) return;
    function requireSaved() { if (dirty) throw Error('请先保存当前修改，再操作对应版本。'); }
    actions.append(button('回放三类样例', () => void run(async () => {
      requireSaved();
      const {validation} = await call(`/${card.id}/validate`,'POST',{version:record.version});
      await refresh(); notify(validation.passed ? '三类样例均已通过实际执行器回放。' : '回放未通过，请查看下方明细。',!validation.passed);
    })));
    if (record.validation) {
      const result = details(editor, '回放结果', true);
      for (const err of record.validation.errors) result.append(make('p', err,'exp-error'));
      for (const row of record.validation.cases) result.append(make('p',`${sampleStates[row.expected]} · ${row.passed ? '通过' : '未通过'} · 实际${sampleStates[row.actual] || row.actual}。 ${row.reason}`, row.passed ? '' : 'exp-error'));
    }
    const lifecycle = details(editor,'版本与生效记录',true);
    const reviewer = field(lifecycle,'操作负责人','',{hint:'确认依据、适用范围及例外后发布。回退会恢复上一生效版本，首版回退后停用。'});
    const controls = make('div', undefined, 'exp-actions');
    async function update(action, version) {
      requireSaved();
      if (!reviewer.value.trim()) { reviewer.focus(); throw Error('请填写操作负责人。'); }
      const result = await call(`/${card.id}/${action}`,'POST',{version,reviewer:reviewer.value});
      await refresh(); notify(result.card.activeVersion ? `当前生效版本 v${result.card.activeVersion}。` : '已停用此经验。'); onChange?.();
    }
    const publish = button(`发布 v${record.version}`, () => void run(() => update('publish',record.version)));
    publish.disabled = !record.validation?.passed || card.activeVersion === record.version;
    controls.append(publish);
    if (card.activeVersion) controls.append(button(`回退 v${card.activeVersion}`, () => void run(() => update('rollback',card.activeVersion))));
    lifecycle.append(controls);
    reviewer.oninput = event => event.stopPropagation();
    for (const e of [...card.events].reverse()) lifecycle.append(make('p',`${new Date(e.at).toLocaleString()} · ${e.reviewer} · ${e.action === 'publish' ? '发布' : '回退'} · ${e.from ? 'v'+e.from : '停用'} → ${e.to ? 'v'+e.to : '停用'}`));
    const history = details(lifecycle, `查看保存的 ${card.versions.length} 个版本`);
    for (const v of [...card.versions].reverse()) {
      const entry = details(history, `v${v.version} · ${new Date(v.createdAt).toLocaleString()}`);
      for (const [key,label] of Object.entries(fieldLabels)) entry.append(make('p',`${label} · ${v.fields[key] || '未填'}`));
    }
  }
  try { await refresh(); } catch (err) { notify(err.message,true); render(); }
}
