import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createJobService } from './job-service.mjs';
import { imageTools } from './job-runner.mjs';

const sample = new Blob([await readFile(new URL('./sample.jpg', import.meta.url))], { type: 'image/jpeg' });
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const terminal = job => !['queued', 'running'].includes(job.status);

async function local(t, { tools, ...settings } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'packaging-job-test-'));
  let service;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await service.handle(req, res, url)) return;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = tools?.(url.pathname, req.method, Buffer.concat(chunks));
    res.writeHead(response == null ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response ?? { error: '测试工具不可用' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const open = (overrides = {}) => createJobService({ dataDir, origin, ...settings, ...overrides });
  service = open();
  t.after(async () => {
    await service.close();
    server.close();
    await once(server, 'close');
    await rm(dataDir, { recursive: true, force: true });
  });
  async function request(path, body, expected = 200) {
    const options = body == null ? undefined : {
      method: 'POST', headers: { Origin: origin, 'X-Review-Client': 'workbench',
        ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body)
    };
    const response = await fetch(origin + '/api/jobs' + path, options);
    const payload = await response.json();
    assert.equal(response.status, expected, JSON.stringify(payload));
    return payload;
  }
  async function wait(id, done = terminal) {
    for (let n = 0; n < 200; n++) {
      const { job } = await request('/' + id);
      if (done(job)) return job;
      await delay(25);
    }
    assert.fail('任务未到达预期状态');
  }
  return { request, wait, async restart(overrides) {
    await service.close();
    service = open(overrides);
  } };
}

function upload(clientId, name = '原稿.jpg') {
  const form = new FormData();
  form.set('proof', sample, name);
  form.set('category', 'food');
  form.set('clientId', clientId);
  return form;
}

function initialPage(job) {
  const { key, name, type } = job.materials.proofs[0];
  return { id: 'p1-1', assetKey: key, inputKey: key, label: name, type, ocr: 'done', ocrRefined: true };
}

const checks = [
  { id: 'match', title: '已核对项', state: 'match' },
  { id: 'difference', title: '核对配料', state: 'difference', reason: '存在差异', sourceIssueId: 'original' },
  { id: 'proof', title: '标示字高', state: 'needs-evidence', pageId: 'p1-1', reason: '缺少实际尺寸' }
];

test('task creation, manual disposition and supplement retries are persisted and idempotent', async t => {
  let runs = 0;
  const { request, wait, restart } = await local(t, {
    runner: async ({ job }) => {
      runs++;
      const { project } = job;
      if (!project.pages.length) project.pages.push(initialPage(job));
      project.issues = [{ id: 'original', title: '核对配料', status: 'pending', reason: '核对原记录' }];
      return project;
    },
    checkBuilder: () => structuredClone(checks)
  });
  const { job: { id } } = await request('', upload('new-job'), 202);
  assert.equal((await request('', upload('new-job'))).job.id, id);
  await request('', upload('new-job', '另一稿.jpg'), 409);
  const path = '/' + id;
  assert.equal((await wait(id)).exceptionCount, 2);

  const decide = body => request(path + '/decisions', { attempt: 1, ...body });
  const accepted = { checkId: 'difference', decision: 'accepted', note: '以原配方为准', decisionId: 'action-1' };
  assert.equal((await decide(accepted)).job.exceptionCount, 1);
  assert.equal((await decide(accepted)).job.decisionCount, 1);
  let result = (await decide({ checkId: 'proof', decision: 'dismissed' })).job;
  assert.equal(result.status, 'completed');
  assert.equal(result.progress.stage, 'completed');
  assert.equal(result.exceptionCount, 0);
  await restart();
  assert.equal((await request(path)).job.status, 'completed');
  result = (await decide({ checkId: 'difference', decision: 'pending' })).job;
  assert.equal(result.status, 'needs_review');
  assert.equal(result.exceptionCount, 1);
  let bundle = await request(path + '/bundle');
  assert.deepEqual(bundle.project.issues, [{ id: 'original', title: '核对配料', status: 'pending', reason: '核对原记录' }]);

  const retryBody = new FormData();
  retryBody.set('attempt', '1');
  retryBody.set('formula', sample, '补配方.jpg');
  result = (await request(path + '/retry', retryBody, 202)).job;
  assert.equal(result.decisionCount, 0);
  assert.equal(result.attempt, 2);
  assert.equal(result.versions[0].attempt, 1);
  assert.equal(result.decisions.length, 3);
  assert.equal((await request(path + '/retry', retryBody)).job.attempt, 2);
  await request(path + '/retry', { attempt: 1 }, 409);
  await wait(id);
  await restart();
  assert.equal((await request(path + '/retry', retryBody)).job.attempt, 2);
  assert.equal(runs, 2);
  assert.equal((await request(path)).job.exceptionCount, 2);
});

test('reopening the local store resumes from its last checkpoint and retains a failed run', async t => {
  const { request, wait, restart } = await local(t, {
    runner: async ({ job }, { checkpoint, signal }) => {
      job.project.pages.push(initialPage(job));
      checkpoint({ project: job.project, progress: { stage: 'ocr', message: '已保存识别结果', done: 1, total: 1 } });
      await once(signal, 'abort');
      return job.project;
    },
    checkBuilder: () => structuredClone(checks.slice(0, 1))
  });
  const { job: { id } } = await request('', upload('resume-job'), 202);
  await wait(id, job => job.status === 'running' && job.progress.done === 1);
  await restart({ runner: async ({ job }) => {
    if (job.project.pages[0]?.ocr !== 'done') throw Error('识别 checkpoint 丢失');
    job.project.errors = ['审查工具执行失败'];
    return job.project;
  } });
  const job = await wait(id);
  assert.equal(job.attempt, 1);
  assert.equal(job.pages.length, 1);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, '审查工具执行失败');
  const exception = job.checks.find(check => check.reason === '审查工具执行失败');
  const { job: handled } = await request('/' + id + '/decisions', { checkId: exception.id, decision: 'dismissed' });
  assert.equal(handled.exceptionCount, 0);
  assert.equal(handled.status, 'failed');
});

test('the background worker crops the original and refines saved OCR text using local OCR', async t => {
  const bytes = Buffer.from(await sample.arrayBuffer());
  try { assert.match(imageTools(bytes).cropPhoto([0, 0, 1, 1]), /^data:image\/jpeg;base64,/); }
  catch (error) {
    if (/缺少 Pillow|ENOENT/.test(error.message)) return t.skip(error.message);
    throw error;
  }
  const full = [
    { text: '【配料】低聚粜糖，乳酸孚', box: [.7, .1, .24, .02] },
    { text: '球菌DEMC-60', box: [.7, .124, .17, .02] }
  ];
  let fullReads = 0, cropReads = 0;
  const { request, wait, restart } = await local(t, {
    runner: async ({ job }) => {
      const page = initialPage(job);
      job.project.pages = [{ ...page, lines: full, ocrRefined: undefined }];
      return job.project;
    },
    tools(path, method, body) {
      if (path === '/api/ai') return method === 'GET' ? { available: true } : { findings: [], checks: [] };
      if (path === '/patent-register.json') return { patents: [] };
      if (path === '/api/ocr') {
        if (body.subarray(0, 8).equals(pngSignature)) {
          cropReads++;
          return { lines: [
            { text: '〖配料] 低聚果糖，乳酸乳', box: [.043, .121, .906, .362] },
            { text: '球菌DEMC-60', box: [.043, .534, .630, .362] }
          ] };
        }
        fullReads++;
        return { lines: full };
      }
    }
  });
  const { job: { id } } = await request('', upload('ocr-recovery'), 202);
  await wait(id);
  await restart({ runner: undefined });
  await request('/' + id + '/retry', { attempt: 1 }, 202);
  const result = await wait(id);
  assert.equal(result.status, 'needs_review', result.error);
  assert.equal(fullReads, 0);
  assert.equal(cropReads, 1);
  const bundle = await request('/' + id + '/bundle');
  assert.match(bundle.project.pages[0].lines[0].alternate, /低聚果糖/);
});
