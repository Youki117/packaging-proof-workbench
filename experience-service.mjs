import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import JSZip from 'jszip';
import xmlJs from 'xml-js';
import { fieldLabels, replayExperience } from './experience-rules.mjs';

const trim = (v, max = 3000) => {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > max) throw Error('字段格式不正确或内容过长。');
  return v.trim();
};
const oneOf = (v, list) => {
  if (!list.includes(v)) throw Error('数据中有不支持的类型或状态。');
  return v;
};
const templateUrl = new URL('./包装审查经验登记模板.xlsx', import.meta.url);
const error = (message, status) => Object.assign(Error(message), { status });

function normalize(input) {
  const fields = Object.fromEntries(Object.keys(fieldLabels).map(key => [key, trim(input.fields?.[key])]));
  if (!Object.values(fields).some(Boolean)) throw Error('请至少填写一栏经验。');
  const scope = input.scope ?? {};
  const rule = input.rule ?? {};
  if (input.examples && (!Array.isArray(input.examples) || input.examples.length > 30)) throw Error('最多可设置 30 条回放样例。');
  const context = {};
  const source = input.context ?? {};
  for (const key of ['jobId','projectId','pageId','issueId','checkId','feedbackId','pageLabel','quote','originalSuggestion','humanDecision','humanNote','source','location','type','recordedAt','sample']) {
    if (typeof source[key] === 'boolean' && key === 'sample') context[key] = source[key];
    else if (source[key]) context[key] = trim(source[key], 3500);
  }
  if (source.box?.length === 4 && source.box.every(Number.isFinite)) context.box = source.box;
  return { fields, scope: { category: oneOf(scope.category || 'all', ['all','food','pet']), site: trim(scope.site, 128), product: trim(scope.product, 180) },
    rule: { type: oneOf(rule.type || 'draft', ['draft','whole-term','fixed-text']), field: trim(rule.field, 128), expected: trim(rule.expected, 500),
      pageLabel: trim(rule.pageLabel, 180), requireFormula: rule.requireFormula === true },
    examples: (input.examples ?? []).map(item => ({ expected: oneOf(item.expected, ['difference','match','needs-evidence']),
      text: trim(item.text), pageLabel: trim(item.pageLabel, 180), formulaTerm: trim(item.formulaTerm, 500) })), context };
}

const asArray = v => v == null ? [] : Array.isArray(v) ? v : [v];
const flattened = node => [node?._text, ...asArray(node?.t).map(flattened), ...asArray(node?.r).map(flattened)].filter(v => v != null).join('');
const readXml = source => xmlJs.xml2js(source, { compact: true, ignoreDeclaration: true, ignoreComment: true,
  elementNameFn: name => name.split(':').at(-1) });

async function importRows(file) {
  if (!file.filename?.toLowerCase().endsWith('.xlsx') || typeof file.base64 !== 'string' || !file.base64) throw Error('请选择已填写的 .xlsx 登记模板。');
  const zip = await JSZip.loadAsync(Buffer.from(file.base64, 'base64'));
  let expanded = 0;
  async function xml(path) {
    const part = zip.file(path);
    if (!part) throw Error('工作簿缺少必要的工作表。');
    expanded += part._data.uncompressedSize;
    if (expanded > 12 * 1024 * 1024) throw Error('登记工作簿展开后过大。');
    return readXml(await part.async('string'));
  }
  const wb = await xml('xl/workbook.xml');
  const sheet = asArray(wb.workbook?.sheets?.sheet).find(s => s._attributes?.name === '经验登记');
  if (!sheet) throw Error('缺少「经验登记」工作表，请使用登记模板。');
  const rels = await xml('xl/_rels/workbook.xml.rels');
  const rel = asArray(rels.Relationships.Relationship).find(r => r._attributes.Id === sheet._attributes['r:id'])?._attributes;
  const target = rel?.Target || '';
  const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('xl', target));
  if (rel?.TargetMode === 'External' || !path.startsWith('xl/worksheets/')) throw Error('工作表关系无效。');
  const shared = zip.file('xl/sharedStrings.xml') ? asArray((await xml('xl/sharedStrings.xml')).sst.si).map(flattened) : [];
  const rows = asArray((await xml(path)).worksheet?.sheetData?.row).map(row => {
    const cells = {};
    for (const c of asArray(row.c)) {
      const col = /^([A-G])[0-9]+$/u.exec(c._attributes?.r)?.[1];
      if (!col) continue;
      const type = c._attributes.t;
      if (c.f || type === 'e') throw Error(`请将登记表 ${c._attributes.r} 的公式或错误值改为文字。`);
      cells[col] = trim(type === 's' ? shared[Number(flattened(c.v))] : type === 'inlineStr' ? flattened(c.is) : flattened(c.v));
    }
    return { number: Number(row._attributes.r), cells };
  });
  const headers = Object.values(fieldLabels);
  const columns = ['A','B','C','D','E'];
  if (!rows.some(row => row.number === 4 && columns.every((col, i) => row.cells[col] === headers[i]))) throw Error('经验登记前五栏表头与模板不一致。');
  return rows.filter(row => row.number >= 6 && columns.some(col => row.cells[col])).map(row => {
    const fields = Object.fromEntries(Object.keys(fieldLabels).map((key, i) => [key, row.cells[columns[i]] || '']));
    return normalize({ fields, context: { source: `${trim(file.filename, 245)} · 经验登记!${row.number}`, type: row.cells.F, location: row.cells.G } });
  });
}

async function parseBody(req, limit) {
  if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw error('请提交 JSON 数据。', 415);
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw error('提交的数据过大。', 413);
    parts.push(part);
  }
  const data = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('数据格式不正确。');
  return data;
}

export function createExperienceService({ dataDir }) {
  let db;
  function database() {
    if (!db) {
      mkdirSync(dataDir, { recursive: true });
      db = new DatabaseSync(join(dataDir, 'experiences.sqlite'));
      db.exec(`PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, payload TEXT NOT NULL);`);
    }
    return db;
  }
  const all = () => database().prepare('SELECT payload FROM cards ORDER BY rowid DESC').all().map(row => JSON.parse(row.payload));
  const persist = card => database().prepare('INSERT OR REPLACE INTO cards(id,payload) VALUES(?,?)').run(card.id, JSON.stringify(card));
  const versionOf = (card, number) => card.versions.find(entry => entry.version === number);
  function transact(fn) {
    const databaseHandle = database();
    databaseHandle.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      databaseHandle.exec('COMMIT');
      return result;
    } catch (err) {
      databaseHandle.exec('ROLLBACK');
      throw err;
    }
  }
  function query(id) {
    const raw = database().prepare('SELECT payload FROM cards WHERE id=?').get(id);
    if (!raw) throw error('找不到这张经验卡。', 404);
    return JSON.parse(raw.payload);
  }
  function save(input, content = normalize(input)) {
    const card = input.id ? query(trim(input.id, 128)) : { id: randomUUID(), activeVersion: null, versions: [], events: [] };
    const latest = card.versions.at(-1);
    if (latest && input.baseVersion !== latest.version) throw error('经验已有新版，请重新打开后编辑。', 409);
    const version = (latest?.version || 0) + 1;
    card.versions.push({ ...content, id: card.id, version, createdAt: new Date().toISOString() });
    persist(card);
    return card;
  }
  function act(id, action, body) {
    const card = query(id);
    const target = versionOf(card, body.version);
    if (!target) throw error('经验版本不存在或已变化。', 409);
    const at = new Date().toISOString();
    if (action === 'validate') {
      const validation = { ...replayExperience(target), at };
      target.validation = validation;
      persist(card);
      return { card, validation };
    }
    const reviewer = trim(body.reviewer, 90);
    if (!reviewer) throw Error('请填写负责本次操作的人员。');
    if (action === 'publish') {
      if (body.version !== card.versions.at(-1).version || body.version === card.activeVersion) throw error('当前状态只允许发布最新未生效版本。', 409);
      if (!target.validation?.passed || !replayExperience(target).passed) throw error('请先完成并通过该版本的三类样例回放。', 409);
      card.events.push({ action, from: card.activeVersion, to: body.version, at, reviewer });
      card.activeVersion = body.version;
    } else {
      if (card.activeVersion !== body.version) throw error('生效版本已变化，请刷新后重试。', 409);
      const published = card.events.findLast(event => event.action === 'publish' && event.to === card.activeVersion);
      const previous = published?.from ?? null;
      card.events.push({ action, from: card.activeVersion, to: previous, at, reviewer });
      card.activeVersion = previous;
    }
    persist(card);
    return { card };
  }
  const send = (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control':'no-store','X-Content-Type-Options':'nosniff' }); res.end(JSON.stringify(payload)); };
  async function handle(req, res, url) {
    const path = url.pathname;
    if (path !== '/api/experiences' && !path.startsWith('/api/experiences/')) return false;
    try {
      if (req.method === 'GET' && path === '/api/experiences/template') {
        const file = await readFile(templateUrl);
        res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('包装审查经验登记模板.xlsx'), 'X-Content-Type-Options': 'nosniff' });
        res.end(file);
      } else if (req.method === 'GET' && path === '/api/experiences') send(res, 200, { cards: all() });
      else if (req.method === 'POST') {
        if (req.headers.origin && req.headers.origin !== url.origin) throw error('请求来源与当前工作台不一致。', 403);
        const body = await parseBody(req, path.endsWith('/import') ? 7 * 1024 * 1024 : 256 * 1024);
        if (path === '/api/experiences') send(res, 201, transact(() => ({ card: save(body) })));
        else if (path === '/api/experiences/import') {
          const entries = await importRows(body);
          const summary = transact(() => {
            const fingerprint = v => JSON.stringify([v.fields, v.context.type || '', v.context.location || '']);
            const seen = new Set(all().flatMap(c => c.versions.map(fingerprint)));
            const created = [];
            for (const entry of entries) {
              const key = fingerprint(entry);
              if (!seen.has(key)) { created.push(save({}, entry).id); seen.add(key); }
            }
            return { created, duplicates: entries.length - created.length, rows: entries.length };
          });
          send(res, 200, summary);
        } else {
          const match = /^\/api\/experiences\/([\w-]+)\/(validate|publish|rollback)$/u.exec(path);
          if (!match) throw error('找不到经验操作。', 404);
          send(res, 200, transact(() => act(match[1], match[2], body)));
        }
      } else throw error('找不到经验操作。', 404);
    } catch (err) {
      const internal = /SQLITE|ENOENT|EPERM|EACCES/u.test(err.code || '');
      send(res, internal ? 500 : err.status || 400, { error: internal ? '本机经验存储不可用。' : err.message });
    }
    return true;
  }
  return { handle, listPublished: async () => all().filter(card => card.activeVersion !== null).map(card => versionOf(card, card.activeVersion)),
    close() { db?.close(); db = undefined; } };
}
