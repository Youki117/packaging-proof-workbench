import { compareCfuClaims, compareFormulaCfu, compareFormulaIngredients, findLabelField, nutritionTables, resolveProofCategory } from './review.mjs';
import { FOOD_LABEL_FIELDS, PET_EXTENDED_FIELDS, PET_PRODUCTION_FIELDS } from './rules.mjs';
import { explicitProofName, intersectsBox, recoveredCfuLines, reviewSections, proofNameCandidates } from './agent.mjs';
import { reviewPatents } from './patents.mjs';
import { applyExperiences } from './experience-rules.mjs';

const normalize = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const usable = box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
  && box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0 && box[0]+box[2] <= 1.001 && box[1]+box[3] <= 1.001;
const check = (id, title, state, reason, extra = {}) => ({ id, title, state, reason, ruleVersion: 'proof-1', ...extra });
const locate = (page, line) => line ? { pageId: page.id, box: line.box, quote: line.quote ?? line.text } : {};
const source = (formula, row) => [formula?.name, row.cell].filter(Boolean).join(' · ');
const ordinary = state => state === 'checked' ? 'match' : state === 'difference' ? 'difference' : 'needs-evidence';

const quantityUnits = {
  '千克': 1000, kg: 1000, '克': 1, g: 1, '毫克': .001, mg: .001,
  '升': 1000, l: 1000, '毫升': 1, ml: 1
};
const quantityUnitPattern = Object.keys(quantityUnits).join('|');
const totalWithPacks = new RegExp(
  String.raw`(?:净含量|净重|规格)[】\]〗〕}:：]*(\d+(?:\.\d+)?)(${quantityUnitPattern})\((\d+(?:\.\d+)?)(${quantityUnitPattern})(?:/[袋条支包瓶盒罐杯片粒])?[x×*](\d+)(?:[袋条支包瓶盒罐杯片粒])?\)`,
  'gu'
);
const volumeUnits = /^(?:毫升|升|ml|l)$/u;

function quantityChecks(page) {
  return page.lines.flatMap((line, index) =>
    Array.from(normalize(line.text).matchAll(totalWithPacks)).flatMap((match, ordinal) => {
      const [, total, unit, portion, portionUnit, count] = match;
      if (volumeUnits.test(unit) !== volumeUnits.test(portionUnit)) return [];
      if (!Number.isSafeInteger(Number(count))) return [];
      const computed = Number(portion) * quantityUnits[portionUnit] * Number(count) / quantityUnits[unit];
      const stated = Number(total);
      if (!(stated > 0 && computed > 0) || !Number.isFinite(stated) || !Number.isFinite(computed)) return [];
      const same = Math.abs(stated - computed) <= Number.EPSILON * 4 * Math.max(stated, computed);
      const evidence = locate(page, line);
      const reason = '标示总量为 ' + total + ' ' + unit + '，' + portion + ' ' + portionUnit + ' × ' + count + ' = '
        + Number(computed.toPrecision(15)) + ' ' + unit + '。' + (same ? '两者一致。' : '两者不一致，请核实总量与分装规格。');
      const id = 'quantity:' + page.id + ':' + index + (ordinal ? ':' + ordinal : '');
      return [check(id, '净含量与分装规格', same ? 'match' : 'difference', reason,
        { ...evidence, evidence: [evidence], ruleVersion: 'quantity-product/1', execution: 'done', ...(same ? {} : { requiresDecision: true }) })];
    }));
}

function labelChecks(pages, category, hasNutritionTable) {
  const fields = category === 'pet' ? [...PET_PRODUCTION_FIELDS, ...PET_EXTENDED_FIELDS] : FOOD_LABEL_FIELDS;
  return fields.filter(field => !hasNutritionTable || field.title !== '营养成分表').map(field => {
    const { title, missing } = field;
    for (const page of pages) {
      const line = findLabelField(page.lines, field);
      if (line) return check('field:'+title, title+' · 稿面内容', 'match', '已定位这项标示的原稿内容。',
        { ...locate(page,line), basisValue: category });
    }
    const emptyHeading = title==='联系方式' && pages.flatMap(page=>page.lines.map(line=>({page,line})))
      .find(({line})=>/^[【\[（(]?(?:联系方式|联系电话|服务热线|电话)[】\]）):：]*$/u.test(normalize(line.text)));
    if (title === '产品名称') {
      const partial = partialProofName(pages);
      if (partial) return check('field:' + title, '回看原稿确认品名', 'needs-review',
        '已定位品名标题，后面的字形未能可靠读出。请打开原稿核实或补清晰局部。', partial);
    }
    return check('field:'+title,title+' · 稿面内容','needs-evidence',emptyHeading
      ? '已定位电话标题，尚未读到相应号码。请核对原稿并补充可验证的联系方式。':missing,
      { ...locate(emptyHeading?.page,emptyHeading?.line), basisValue: category });
  });
}

function partialProofName(pages) {
  for (const page of pages) {
    const line = page.lines.find(line => /^(?:[【\[])?(?:产品名(?:称)?|品名)[】\]:：]*$/u.test(normalize(line.text)));
    if (!line) continue;
    const [x, y, w, h] = line.box;
    const left = line.rotation === 180 ? Math.max(0, x - 2 * w) : x;
    const right = line.rotation === 180 ? x + w : Math.min(1, x + 3 * w);
    return { ...locate(page, line), box: [left, y, right - left, h] };
  }
}

function nutritionChecks(tables) {
  return tables.flatMap(({ page, heading, energy, empty }, index) => {
    const suffix = index ? ':' + page.id + ':' + index : '';
    if (empty) return [check('nutrition:values' + suffix, '营养成分表 · 核对空白数值', 'needs-review',
      '原稿识别到能量及其他营养项目的单位，但未读到数值。请核对原表是否留空；如需补填，请使用本款对应版本的检测或计算依据。',
      locate(page, empty))];
    if (!energy) return [check('field:营养成分表' + suffix, '营养成分表 · 数值读取', 'needs-evidence',
      '已定位营养成分表，尚未读到可与能量项目关联的数值和单位。请核对该区域或补可读局部。', locate(page, heading))];
    return [
      check('field:营养成分表' + suffix, '营养成分表 · 稿面内容', 'match', '已定位表头和能量数值。', locate(page, energy)),
      check('nutrition:report' + suffix, '营养标示数值 · 检测依据', 'needs-evidence',
        '已读到稿面能量值。请提供本产品对应版本的营养检测或获准使用的计算依据，以核对表内数值及单位。', locate(page, energy))
    ];
  });
}

function nameCheck(pages) {
  const names = [];
  for (const page of pages) {
    for (const line of page.lines) {
      const value = explicitProofName(line.text);
      if (!value) continue;
      const verification = page.agentRun?.verification?.find(item => item.nameLabel && item.quote === line.text
        && item.box?.every((coordinate, index) => coordinate === line.box[index]));
      const reread = explicitProofName(verification?.read ?? '');
      names.push({ value: reread ?? value, ...(reread && { reread: verification.read }),
        ...locate(page, reread ? { ...line, quote: verification.read } : line) });
    }
  }
  const first = names[0];
  const distinct = names.find(item => normalize(item.value)!==normalize(first?.value));
  const result = (state,reason,evidence={}) => check('name:across-proof','跨面品名',state,reason,evidence);
  if (distinct) return result('needs-review', '两处品名读数不同，请先核实原图及其所属产品和包装层级。',
    {...distinct, reference:first.quote, evidence:[first,distinct]});
  if (names.length > 1 && names.every(item => item.reread)) {
    return result('match', '原图复读确认各处显式品名一致。', { ...first, evidence: names });
  }
  if (names.length>1 && names.some(item=>item.pageId!==first.pageId)) {
    return result('match','不同版面的显式品名字段一致。',{...first,evidence:names});
  }
  if (first) {
    for (const page of pages) {
      const front = /正面|主展示面/u.test(page.face ?? page.label ?? '');
      const line = front && page.id!==first.pageId && page.lines.find(line=>normalize(line.text)===normalize(first.value));
      if (line) return result('match','正面整行品名与另一版面的品名字段逐字一致。',{...first,evidence:[first,locate(page,line)]});
    }
  }
  const lines = pages.flatMap(page=>page.lines);
  const candidates = proofNameCandidates(lines);
  return result(candidates.length?'needs-review':'needs-evidence', candidates.length
    ? '发现相近品名「'+candidates.map(c=>c.quote).join('」「')+'」，请核实两处原图及产品身份。'
    : '尚缺两处能分别归属于正面和背标的完整品名。', first ?? {});
}

function formulaChecks(pages, formula) {
  const observed = pages.map(page => {
    const lines = recoveredCfuLines(page.lines,page.evidenceChecks);
    const local = Object.values(page.agentRun?.local ?? {});
    return {page, lines, ingredients:compareFormulaIngredients(lines,page.id,formula,local.flatMap(x=>x.query?[x.query]:[])),
      cfu:compareFormulaCfu(lines,page.id,formula,local.filter(x=>x.additive&&Array.isArray(x.lines)).map(x=>x.lines))};
  });
  const output = [];
  if (!formula || !(formula.ingredients?.length || formula.rows?.length)) {
    output.push(check('formula:source','关联配方','needs-evidence','尚无可追溯的配方明细，请补同版配方及对应行。'));
    return output;
  }
  for (const [i,row] of (formula.ingredients ?? []).entries()) {
    const candidates = observed.map(x=>x.ingredients[i]).filter(Boolean);
    const found = candidates.find(x=>x.state==='checked');
    const proof = found ?? candidates.find(x=>x.box);
    const linked = Boolean(normalize(formula.name) && normalize(row.cell));
    output.push(check('ingredient:'+normalize(row.name),'配方独立名称 · '+row.name,found&&linked?'match':'needs-evidence',
      !linked?'缺少配方文件或行号。':proof?.reason ?? '尚无可读的配料栏。',
      {pageId:proof?.pageId,box:proof?.box,quote:proof?.quote,reference:source(formula,row),basisValue:row.amount ?? ''}));
  }
  const aggregate = [];
  for (const [i,row] of (formula.rows ?? []).entries()) {
    const options = observed.map(x=>x.cfu.rows[i]).filter(Boolean);
    const measured = options.filter(x=>Number.isFinite(x.value));
    const conflict = new Set(measured.map(x=>x.value)).size>1;
    const unread = options.find(x=>x.state==='pending' && x.box);
    const proof = measured[0] ?? unread ?? options[0] ?? {};
    const linked = Boolean(normalize(formula.name) && normalize(row.cell) && Number.isFinite(row.perGram));
    const state = conflict || unread || !linked ? 'needs-evidence' : ordinary(proof.state);
    aggregate.push({...proof,state:state==='needs-evidence'?'pending':proof.state});
    output.push(check('cfu:'+normalize(row.name),'每克活菌数 · '+row.name,state,
      !linked?'缺少配方文件名或对应行号。':conflict?'不同版面读到不同数值，请核对各处原图。':unread?.reason ?? proof.reason ?? '缺少每克明细。',
      {pageId:proof.pageId,box:proof.box,quote:proof.quote??proof.issue?.quote,reference:source(formula,row),basisValue:row.perGram,sourceIssueId:proof.issue?.id}));
  }
  const allLines = observed.flatMap(x=>x.lines);
  const names = new Set(observed.flatMap(x=>x.cfu.observedNames ?? []));
  const complete = aggregate.length>0 && aggregate.every(x=>x.state!=='pending') && names.size===aggregate.length;
  if (formula.rows?.length) for (const {page,lines} of observed) {
    const claims = compareCfuClaims(lines,page.id,aggregate,formula,complete,allLines);
    for (const [i,row] of claims.entries()) {
      output.push(check('claim:'+page.id+':'+i,'活菌数声称 · '+row.quote,ordinary(row.state),row.reason,
        {...locate(page,row), reference:formula.name, sourceIssueId:row.issue?.id,
          evidence:aggregate.filter(item=>item.quote).map(item=>({pageId:item.pageId,box:item.box,quote:item.quote,reference:item.cell}))}));
    }
  }
  return output;
}

function domainEvidence(project,pages,category) {
  const checks = [];
  const sections = new Map(pages.map(page=>[page.id,reviewSections(page.lines,category==='pet')]));
  const lines = pages.flatMap(page=>page.lines.map(line=>({page,line})));
  const net = lines.find(({line})=>/净含量|净重/u.test(normalize(line.text)));
  if (net) checks.push(check('quantity:print-height','净含量字高 · 印刷尺寸','needs-evidence',
    '已定位净含量标示。请补成品尺寸、可校准的设计比例或实测记录，以核验实际字符高度。',
    locate(net.page,net.line)));
  for (const page of pages) {
    for (const [group,rows] of Object.entries(page.agentRun?.catalogRows ?? {})) {
      for (const [i,row] of rows.entries()) {
        const state = row.state==='checked' && !row.reference ? 'needs-evidence' : ordinary(row.state);
        checks.push(check('catalog:'+page.id+':'+group+':'+i,'目录查证 · '+row.title,state,row.reason,
          {pageId:page.id,box:row.box,quote:row.title,reference:row.reference,sourceIssueId:row.issueId}));
      }
    }
    for (const entry of page.agentRun?.history ?? []) {
      if (!entry.data?.notLocated && !entry.error) continue;
      if (page.agentRun.history.some(x=>x!==entry && x.tool===entry.tool && x.id===entry.id && !x.error && !x.data?.notLocated)) continue;
      const section = sections.get(page.id).find(x=>x.id===entry.id);
      if (entry.data?.notLocated && section && [...sections.values()].flat().some(s=>s.title===section.title && !s.search && s.query)) continue;
      checks.push(check('tool:'+page.id+':'+entry.tool+':'+(entry.id??0),'查证缺口 · '+(section?.title??entry.tool),'needs-evidence',
        entry.error??'工具已查找，尚未定位到目标栏。请补对应版面。',{pageId:page.id}));
    }
  }
  const additives = new Map(pages.map(page=>[page.id,sections.get(page.id).filter(s=>s.title==='核对添加剂组成'||s.title==='核对配料名称').map(s=>s.query)]));
  const patents = project.patentRegister?.patents ? reviewPatents(pages,additives,project.patentRegister)
    : project.patentReview ?? reviewPatents(pages,additives);
  for (const [i,row] of (patents?.rows ?? []).entries()) {
    checks.push(check('patent:'+(row.id??i),row.title,ordinary(row.state),row.reason,
      {pageId:row.pageId,box:row.box,quote:row.quote,reference:row.reference??patents.reference,sourceIssueId:row.id}));
  }
  return checks;
}

function addIssues(checks,issues) {
  for (const issue of issues ?? []) {
    if (issue.status==='dismissed' || issue.type==='names' && Array.isArray(issue.lineIndexes) && !issue.conclusion && !issue.note && issue.status!=='accepted') continue;
    const existing = checks.find(item=>item.sourceIssueId===issue.id || (issue.quote && item.pageId===issue.pageId && item.quote===issue.quote &&
      (issue.title===item.title || issue.source==='formula' && (item.id.startsWith('cfu:')||item.id.startsWith('claim:')))));
    if (existing) { existing.sourceIssueId=issue.id; continue; }
    const state = issue.status==='accepted'?'difference':issue.status==='followup'?'needs-evidence':'needs-review';
    checks.push(check('issue:'+issue.id,issue.title??'原稿疑点',state,issue.conclusion||issue.note||issue.reason||'请核对定位后的原文。',
      {pageId:issue.pageId,box:issue.box??issue.boxes?.[0],quote:issue.quote,reference:issue.source,sourceIssueId:issue.id}));
  }
}

function revisionChecks(previous,current) {
  if (!previous) return current;
  const prior = (previous.checks ?? []).map(row=>({...row}));
  addIssues(prior,previous.issues ?? previous.project?.issues);
  const carried = new Map();
  for (const old of prior) {
    const key = old.previousCheckId ?? old.id;
    const decision = previous.decisions?.findLast(d=>(d.checkId===old.id || d.checkId===key
      || (old.sourceIssueId && d.issueId===old.sourceIssueId)) && (!previous.attempt || d.attempt===previous.attempt));
    const hasOpinion = ['accepted','followup'].includes(decision?.decision ?? old.priorDecision?.decision);
    const execution = /^(?:pages$|execution:|page:|review:|tool:)/u.test(key);
    if (decision?.decision==='dismissed' || !hasOpinion && (execution || !['difference','needs-review','needs-evidence'].includes(old.state))) continue;
    if (!carried.has(key) || old.previousCheckId) carried.set(key,{old,decision});
  }
  const replacements = new Map();
  const unmatched = [];
  for (const [key,{old,decision}] of carried) {
    const repeatable = /^(?:ingredient|cfu|name|field|experience):/u.test(key);
    const sameQuote = row => Boolean(old.quote && normalize(row.quote)===normalize(old.quote)
      && row.title===old.title && row.reference===old.reference);
    const stable = repeatable || /^(?:category$|formula:source$|quantity:|nutrition:|missing:|patent:)/u.test(key);
    const exact = current.find(row=>[old.id,key].includes(row.id) && (stable || sameQuote(row)
      || key.startsWith('page:') && row.title===old.title));
    const moved = exact || !old.quote ? [] : current.filter(sameQuote);
    const now = exact ?? (moved.length===1 ? moved[0] : undefined);
    if (now && replacements.has(now.id)) continue;
    const priorDecision = decision ? {...decision,jobId:previous.id} : old.priorDecision;
    const priorEvidence = { ...(old.priorEvidence ?? {jobId:previous.id??previous.project?.id,pageId:old.pageId,box:old.box,
      quote:old.quote,reason:old.reason,reference:old.reference,basisValue:old.basisValue}), ...(decision?.note && {reason:decision.note}) };
    const sameBasis = now?.reference===priorEvidence.reference && now?.basisValue===priorEvidence.basisValue;
    const originRuleVersion = old.originRuleVersion??old.ruleVersion;
    const resolved = now?.state==='match' && !priorDecision?.note && (key==='category' || repeatable
      && now.ruleVersion===originRuleVersion && now.quote && usable(now.box) && sameBasis);
    const revisionState = resolved?'match':now?.state==='difference'?'difference':'needs-review';
    const revisionReason = resolved?'本版已重跑同一检查，原文及依据支持本项符合。'
      : now?.state==='difference'?'本版仍检出该差异。':'需确认本版是否满足原修改意见。';
    const link = {previousCheckId:key,originRuleVersion,priorEvidence,priorDecision,revisionState,revisionReason};
    if (now) {
      const state = now.state==='match' ? revisionState : now.state;
      replacements.set(now.id,{...now,state,...link});
    } else {
      const title = old.id.startsWith('revision:') ? old.title : '原问题复核 · '+old.title;
      unmatched.push(check('revision:'+key,title,revisionState,revisionReason,{reference:old.reference,...link}));
    }
  }
  return [...current.map(row=>replacements.get(row.id)??row), ...unmatched];
}

export function buildJobChecks(project,{site,product,previous,experiences=[]}={}) {
  const pages = project.pages ?? [];
  const ready = pages.filter(p=>p.ocr==='done' && Array.isArray(p.lines)).map(p=>({...p,lines:p.lines.filter(l=>typeof l?.text==='string' && l.text.trim() && usable(l.box))})).filter(p=>p.lines.length);
  const category = resolveProofCategory(ready.flatMap(p=>p.lines),project.category ?? 'auto');
  const checked = [check('category','适用产品品类',category==='unknown'?'needs-evidence':'match',
    category==='unknown'?'证据不足或品类冲突，请确认适用的产品类别。':'本稿采用'+(category==='pet'?'宠物饲料':'普通食品')+'检查口径。')];
  for (const page of pages) {
    const valid = ready.some(p=>p.id===page.id);
    checked.push(check('page:'+page.id,'版面取证 · '+page.label,valid?'match':'needs-evidence',
      valid?'本版面有可定位的原稿识别行。':page.ocrError||'缺少可定位的识别行，请补清晰完整原稿。',{pageId:page.id}));
    if (page.aiFailure) checked.push(check('review:'+page.id,'预审缺口 · '+page.label,'needs-evidence',String(page.aiFailure),{pageId:page.id}));
  }
  if (!pages.length) checked.push(check('pages','原稿版面','needs-evidence','尚未收到可核对的原稿。'));
  for (const label of project.expectedPages ?? []) {
    if (!pages.some(page=>[page.label,page.face].includes(label))) checked.push(check('missing:'+label,'缺少版面 · '+label,'needs-evidence','任务要求的版面尚未收到。'));
  }
  checked.push(...ready.flatMap(quantityChecks));
  const tables = category === 'pet' ? [] : ready.flatMap(page => nutritionTables(page.lines).map(table => ({ page, ...table })));
  checked.push(...nutritionChecks(tables));
  if (ready.length && category!=='unknown') {
    const fields = labelChecks(ready,category,tables.length>0);
    checked.push(...fields);
    const name = nameCheck(ready);
    const needsNameReread = fields.some(field => field.id === 'field:产品名称' && field.state === 'needs-review');
    const verifiedInSameLine = name.state === 'needs-review' && name.box && (project.issues ?? []).some(issue =>
      issue.glyphVerified && issue.pageId === name.pageId && issue.box && normalize(name.quote).includes(normalize(issue.quote))
      && intersectsBox(name.box, issue.box));
    if (!needsNameReread && !verifiedInSameLine) checked.push(name);
    checked.push(...formulaChecks(ready,project.formula),...domainEvidence(project,ready,category));
  }
  addIssues(checked,project.issues);
  checked.push(...applyExperiences({...project,reviewCategory:category},experiences,{site,product}));
  return revisionChecks(previous,[...new Map(checked.map(row=>[row.id,row])).values()]);
}
