import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInWorker } from './job-runner.mjs';
import { buildJobChecks } from './job-checks.mjs';
import { latestDecision } from './web/task-report.mjs';

const maxFile = 30 * 1024 * 1024;
const maxUpload = 120 * 1024 * 1024;
const now = () => new Date().toISOString();
const stringify = value => JSON.stringify(value, (_, item) => item instanceof Set ? [...item] : item);
function problem(code, message) { throw Object.assign(Error(message), { httpCode: code }); }
function send(res, code, value, mime = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': mime, 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
  res.end(Buffer.isBuffer(value) ? value : stringify(value));
}
function clean(value, length, field) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > length) problem(400, field + ' 格式不正确。');
  return value.trim();
}
async function boundedBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) problem(413, '本次提交的数据过大。');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) problem(413, '本次提交的数据过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readInput(req, requireFiles = false) {
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('multipart/form-data')) {
    const bytes = await boundedBody(req, maxUpload);
    let form;
    try { form = await new Response(bytes, { headers: { 'content-type': type } }).formData(); }
    catch { problem(400, '无法解析上传材料。'); }
    const fields = Object.fromEntries([...form].filter(([,v]) => typeof v === 'string'));
    if (form.getAll('proof').length > 8 || form.getAll('formula').length > 1) problem(400, '一次最多 8 份原稿和一份配方。');
    async function file(value, kind) {
      if (!value || typeof value.arrayBuffer !== 'function' || !value.name || value.size < 1 || value.size > maxFile) problem(400, '单份文件大小须在 1 字节到 30 MB 之间。');
      const name = clean(value.name.split(/[\\/]/).at(-1), 160, '文件名');
      const data = Buffer.from(await value.arrayBuffer());
      let mime;
      if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mime = 'image/png';
      if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) mime = 'image/jpeg';
      if (kind === 'proof' && data.subarray(0, 5).toString() === '%PDF-') mime = 'application/pdf';
      if (kind === 'formula' && /\.xlsx$/i.test(name) && data.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      if (!mime) problem(400, kind === 'proof' ? '原稿支持 PNG、JPEG 或 PDF。' : '配方支持 XLSX、PNG 或 JPEG。');
      return { name, type: mime, data };
    }
    return { fields, proofs: await Promise.all(form.getAll('proof').map(v => file(v, 'proof'))),
      formula: form.has('formula') ? await file(form.get('formula'), 'formula') : undefined };
  }
  if (requireFiles) problem(415, '请使用 multipart/form-data 上传原稿。');
  const data = await boundedBody(req, 64 * 1024);
  let fields = {};
  if (data.length) {
    try { fields = JSON.parse(data); } catch { problem(400, '无法解析 JSON。'); }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) problem(400, '请求格式错误。');
  }
  return { fields, proofs: [] };
}

function options(fields, prior = {}) {
  const opts = {};
  for (const [field, limit] of Object.entries({ name: 140, site: 100, product: 140, category: 12, previousId: 60, clientId: 160 })) {
    opts[field] = clean(fields[field] ?? prior[field], limit, field);
  }
  opts.category ||= 'auto';
  if (!['auto', 'food', 'pet'].includes(opts.category)) problem(400, '不支持的审查品类。');
  opts.allowRemote = fields.allowRemote === undefined ? !!prior.allowRemote : fields.allowRemote === true || fields.allowRemote === 'true';
  return opts;
}
function fingerprint(opts, files) {
  const hash = createHash('sha256').update(JSON.stringify(opts));
  for (const file of files) hash.update(JSON.stringify([file.name, file.type, file.data.length])).update(file.data);
  return hash.digest('hex');
}
function countExceptions(job) {
  return job.checks.filter(check => {
    const action = latestDecision(job, check)?.decision;
    return action === 'followup' || !['accepted', 'dismissed'].includes(action) && !['match', 'not-applicable'].includes(check.state);
  }).length;
}
function meta(job) {
  const { id, name, category, site, product, previousId, allowRemote, progress, status, createdAt, updatedAt, attempt, error } = job;
  return { id, name, category, site, product, previousId, allowRemote, progress, status, createdAt, updatedAt, attempt, error,
    reviewCategory: job.project.reviewCategory, checkCount: job.checks.length, issueCount: job.project.issues.length,
    exceptionCount: countExceptions(job), decisionCount: job.decisions.filter(d => d.attempt === attempt).length };
}
function detail(job) {
  const pages = job.project.pages.map(({ id, label, ocr, ocrEngine, aiFailure, ocrError, agentTrace }) =>
    ({ id, label, ocr, ocrEngine, aiFailure, ocrError, agentTrace, url: '/api/jobs/' + job.id + '/pages/' + id }));
  return { ...meta(job), pages, checks: job.checks, issues: job.project.issues, decisions: job.decisions,
    formula: job.project.formula, materials: job.materials, notes: [...(job.project.attention ?? []), ...(job.project.errors ?? [])],
    versions: job.versions };
}

export function createJobService({ dataDir, origin, getExperiences = async () => [], runner = runInWorker, checkBuilder = buildJobChecks, python } = {}) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // A separate exclusive SQLite transaction is released by the OS on crash.
  // This prevents another instance from claiming this directory's running jobs.
  const lock = new DatabaseSync(join(dataDir, 'owner.sqlite'));
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch { lock.close(); throw Error('任务目录已由另一个工作台进程使用。'); }
  const dbPath = join(dataDir, 'jobs.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,client TEXT UNIQUE, fingerprint TEXT, state TEXT NOT NULL, doc TEXT NOT NULL); CREATE TABLE IF NOT EXISTS assets(job TEXT NOT NULL,key TEXT NOT NULL,data BLOB NOT NULL,PRIMARY KEY(job,key)); CREATE TABLE IF NOT EXISTS attempts(job TEXT NOT NULL,n INTEGER NOT NULL,doc TEXT NOT NULL,PRIMARY KEY(job,n));');
  const get = id => { const row = db.prepare('SELECT doc FROM jobs WHERE id=?').get(id); return row && JSON.parse(row.doc); };
  function save(job) {
    job.updatedAt = now();
    db.prepare('UPDATE jobs SET state=?,doc=? WHERE id=?').run(job.status, stringify(job), job.id);
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const base = () => new URL(typeof origin === 'function' ? origin() : origin).origin;
  const bytesFor = (job, key) => Buffer.from(db.prepare('SELECT data FROM assets WHERE job=? AND key=?').get(job, key).data);
  const addAsset = (id, key, file) => {
    db.prepare('INSERT INTO assets(job,key,data) VALUES(?,?,?)').run(id, key, file.data);
    return { key, name: file.name, type: file.type, size: file.data.length };
  };
  let closed = false, active, controller, uploads = 0, closePromise;
  for (const { doc } of db.prepare("SELECT doc FROM jobs WHERE state='running'").all()) {
    const job = JSON.parse(doc);
    job.status = 'queued'; job.progress.message = '服务已重启，等待从保存的位置继续。';
    save(job);
  }
  async function execute(job) {
    const signal = controller.signal;
    job.status = 'running'; save(job);
    try {
      job.project = await runner({ dbPath, job, origin: base(), python }, { signal, checkpoint: ({ project, progress }) => {
        if (signal.aborted) return;
        job.project = project; job.progress = progress; save(job);
      } });
      if (signal.aborted) return;
      const previous = job.previousId ? get(job.previousId) : undefined;
      const experiences = await getExperiences();
      if (signal.aborted) return;
      job.checks = checkBuilder(job.project, { site: job.site, product: job.product,
        previous: previous && { ...detail(previous), project: previous.project }, experiences });
      const errors = job.project.errors ?? [];
      const attention = job.project.attention ?? [];
      for (const [n, reason] of [...errors, ...attention].entries()) {
        if (!job.checks.some(c => c.reason === reason)) job.checks.push({
          id: 'execution:' + n, title: '未完成的审查', state: 'needs-evidence', reason, ruleVersion: 'runner-1'
        });
      }
      const complete = job.checks.some(c => c.state === 'match') &&
        job.checks.every(c => c.state === 'match' || c.state === 'not-applicable') && !attention.length;
      job.status = errors.length ? 'failed' : complete ? 'completed' : 'needs_review';
      job.error = errors.join(' ');
      job.progress = { stage: job.status, message: errors[0] || attention[0] || (complete ? '适用检查已完成' : '审查结束，请处理例外项'), done: job.project.pages.length, total: job.project.pages.length };
    } catch (error) {
      if (!signal.aborted) {
        job.status = 'failed'; job.error = error.message; job.progress = { ...job.progress, stage: 'failed', message: error.message };
      }
    } finally {
      if (signal.aborted) { job.status = 'queued'; job.progress.message = '已保存进度，等待重启。'; }
      save(job);
    }
  }
  function schedule() {
    if (closed || active) return;
    const row = db.prepare("SELECT doc FROM jobs WHERE state='queued' ORDER BY rowid LIMIT 1").get();
    if (!row) return;
    controller = new AbortController();
    active = execute(JSON.parse(row.doc)).finally(() => { active = undefined; if (!closed) setImmediate(schedule); });
  }
  setImmediate(schedule);
  function decision(job, fields) {
    if (['queued', 'running'].includes(job.status)) problem(409, '任务处理中，请等待该轮结果。');
    if (fields.attempt != null && Number(fields.attempt) !== job.attempt) problem(409, '任务轮次已更新，请刷新后处理。');
    const checkId = clean(fields.checkId, 512, '检查号');
    const issueId = clean(fields.issueId, 512, '疑点号');
    if (Boolean(checkId) === Boolean(issueId)) problem(400, '请选择一项检查或疑点。');
    const target = checkId ? job.checks.find(c => c.id === checkId) : job.project.issues.find(i => i.id === issueId);
    if (!target) problem(404, '未找到该项检查或疑点。');
    const action = fields.decision;
    if (!['accepted','dismissed','followup','pending'].includes(action)) problem(400, '不支持该操作。');
    const note = clean(fields.note, 2000, '意见');
    const decisionId = clean(fields.decisionId, 160, '操作标识');
    const prior = decisionId && job.decisions.find(d => d.id === decisionId);
    if (prior && (prior.attempt !== job.attempt || prior.checkId !== checkId || prior.issueId !== issueId || prior.decision !== action || prior.note !== note)) problem(409, '操作标识已用于另一项处理。');
    const latest = checkId ? latestDecision(job, target) : job.decisions.findLast(d => d.attempt === job.attempt &&
      (d.issueId === issueId || job.checks.some(check => check.id === d.checkId && check.sourceIssueId === issueId)));
    if (!prior && (decisionId || latest?.decision !== action || latest.note !== note)) {
      const item = { id: decisionId || randomUUID(), checkId, issueId, decision: action, note, at: now(), attempt: job.attempt, title: target.title, before: latest?.decision ?? target.state ?? target.status };
      job.decisions.push(item);
      if (['needs_review', 'completed'].includes(job.status)) {
        const pending = countExceptions(job);
        job.status = pending ? 'needs_review' : 'completed';
        job.progress = { ...job.progress, stage: job.status, message: pending ? '请处理剩余例外项' : '本轮例外项已处理' };
      }
      save(job);
    }
  }
  async function route(req, res, parts) {
    const method = req.method, [, id, action, extra] = parts;
    if (req.headers.host !== new URL(base()).host) problem(403, '请通过本机工作台打开。');
    if (method === 'POST' && (req.headers.origin !== base() || req.headers['x-review-client'] !== 'workbench')) problem(403, '请从当前工作台提交。');
    if (!id && method === 'GET') return send(res, 200, { jobs: db.prepare('SELECT doc FROM jobs ORDER BY rowid DESC').all().map(row => meta(JSON.parse(row.doc))) });
    if (!id && method === 'POST') {
      const { fields, proofs, formula } = await readInput(req, true);
      if (!proofs.length) problem(400, '请至少上传一份原稿。');
      const opts = options(fields);
      opts.name ||= proofs[0].name.replace(/\.[^.]+$/, '');
      const digest = fingerprint(opts, formula ? [...proofs, formula] : proofs);
      const prior = opts.clientId && db.prepare('SELECT id,fingerprint FROM jobs WHERE client=?').get(opts.clientId);
      if (prior) {
        if (prior.fingerprint !== digest) problem(409, '请求标识已用于不同的稿件，请重新提交。');
        return send(res, 200, { job: detail(get(prior.id)) });
      }
      if (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','running')").get().n >= 20) problem(429, '任务队列已满，请稍后提交。');
      if (opts.previousId) {
        const previous = get(opts.previousId);
        if (!previous) problem(404, '找不到上一稿任务。');
        if (['running','queued'].includes(previous.status)) problem(409, '上一稿正在审查，请等待结果。');
      }
      const newId = randomUUID();
      const job = transaction(() => {
        const project = { id: newId, name: opts.name, category: opts.category, pages: [], issues: [], nextNumber: 1 };
        const instance = { ...opts, id: newId, project, status: 'queued', attempt: 1, createdAt: now(), updatedAt: now(),
          progress: { stage: 'queued', message: '等待后台处理', done: 0, total: proofs.length }, checks: [], decisions: [], versions: [],
          materials: { proofs: proofs.map((f,n) => addAsset(newId,'proof-' + n,f)), formula: formula && addAsset(newId, 'formula-1', formula) } };
        db.prepare('INSERT INTO jobs(id,client,fingerprint,state,doc) VALUES(?,?,?,?,?)').run(newId, opts.clientId || null, digest, instance.status, stringify(instance));
        return instance;
      });
      setImmediate(schedule);
      return send(res, 202, { job: detail(job) });
    }
    const job = id && get(id);
    if (!job) problem(404, '找不到该任务。');
    if (!action && method === 'GET') return send(res, 200, { job: detail(job) });
    if (action === 'pages' && extra && parts.length === 4 && method === 'GET') {
      const page = job.project.pages.find(p => p.id === extra);
      if (!page) problem(404, '找不到该版面。');
      return send(res, 200, bytesFor(id, page.assetKey), page.type);
    }
    if (parts.length !== 3) problem(404, '接口不存在。');
    if (action === 'bundle' && method === 'GET') {
      if (!job.project.pages.length) problem(409, '尚未生成可导出的版面。');
      const project = structuredClone(job.project);
      delete project.patentRegister;
      for (const page of project.pages) {
        page.dataUrl = 'data:' + page.type + ';base64,' + bytesFor(id, page.assetKey).toString('base64');
        delete page.assetKey; delete page.inputKey;
      }
      const currentDecisions = new Map();
      for (const d of job.decisions.filter(d => d.attempt === job.attempt)) {
        const check = job.checks.find(c => c.id === d.checkId);
        const issueId = d.issueId || check?.sourceIssueId || ('check:' + d.checkId);
        currentDecisions.set(issueId, { d, check });
      }
      for (const [issueId, { d, check }] of currentDecisions) {
        if (d.decision === 'pending') continue;
        let value = project.issues.find(i => i.id === issueId);
        if (!value && check && ['accepted','followup'].includes(d.decision)) {
          value = { id:issueId, type:'manual', source:'job', number:project.nextNumber++, title:check.title,
            reason:check.reason, quote:check.quote ?? '', pageId:check.pageId, box:check.box, boxes:check.box ? [check.box] : [] };
          project.issues.push(value);
        }
        if (value) { value.status = d.decision; value.note = d.note; value.conclusion = d.note || value.reason; }
      }
      res.setHeader('content-disposition', 'attachment; filename="' + id + '.workbench.json"');
      return send(res, 200, { schema:'packaging-workbench.v1', exportedAt: now(), project });
    }
    if (action === 'decisions' && method === 'POST') {
      const { fields } = await readInput(req);
      const latest = get(id); decision(latest, fields); return send(res, 200, { job: detail(latest) });
    }
    if (action === 'retry' && method === 'POST') {
      const { fields, proofs, formula } = await readInput(req);
      const value = get(id);
      if (proofs.length) problem(400, '修订原稿请新建任务并关联上一稿。');
      const opts = options(fields,value);
      const keepOcr = opts.category === value.category;
      if (opts.previousId !== value.previousId || opts.clientId !== value.clientId) problem(400, '重试时不能修改稿件关联和请求标识。');
      const attempt = fields.attempt == null ? value.attempt : Number(fields.attempt);
      const digest = fingerprint(opts, formula ? [formula] : []);
      if (attempt !== value.attempt) {
        if (value.lastRetry?.attempt === attempt && value.lastRetry.digest === digest) return send(res, 200, { job: detail(value) });
        problem(409, '任务轮次已变化。');
      }
      if (['running','queued'].includes(value.status)) problem(409, '该任务已在队列或正在运行。');
      transaction(() => {
        db.prepare('INSERT INTO attempts(job,n,doc) VALUES(?,?,?)').run(id,value.attempt,stringify(value));
        value.versions.push({ attempt:value.attempt, status:value.status, at:now(), checkCount:value.checks.length });
        Object.assign(value,opts); value.error = ''; value.attempt += 1; value.status = 'queued'; value.checks = [];
        value.lastRetry = { attempt, digest };
        value.project = { id, name:value.name, category:value.category, allowedDestination: value.project.allowedDestination, pages:value.project.pages.map(p => {
          const keepPageOcr = keepOcr && p.ocr === 'done';
          return { id:p.id,label:p.label,assetKey:p.assetKey,inputKey:p.inputKey,type:p.type,ocr:keepPageOcr ? 'done' : 'waiting',
            ...(keepPageOcr && { lines:p.lines,ocrEngine:p.ocrEngine,ocrRevision:p.ocrRevision,ocrRefined:p.ocrRefined }) };
        }), issues:[],nextNumber:1 };
        if (formula) value.materials.formula = addAsset(id,'formula-' + value.attempt,formula);
        value.progress = { stage:'queued',message:'已加入重新审查队列',done:0,total:value.project.pages.length }; save(value);
      });
      setImmediate(schedule); return send(res,202,{job:detail(value)});
    }
    problem(404, '接口不存在。');
  }
  return {
    async handle(req, res, url) {
      if (!/^\/api\/jobs(?:\/|$)/.test(url.pathname)) return false;
      const upload = req.method === 'POST' && req.headers['content-type']?.startsWith('multipart/form-data');
      if (closed || (upload && uploads >= 2)) { send(res, 503, {error: '工作台正忙，请稍后重试。'}); return true; }
      if (upload) uploads++;
      try { await route(req, res, url.pathname.slice(5).split('/')); }
      catch (error) { send(res, error.httpCode || 500, { error: error.httpCode ? error.message : '本地任务存储或处理失败。' }); }
      finally { if (upload) uploads--; }
      return true;
    },
    close() {
      if (!closePromise) {
        closed = true; controller?.abort();
        closePromise = Promise.resolve(active).finally(() => { db.close(); lock.close(); });
      }
      return closePromise;
    }
  };
}
