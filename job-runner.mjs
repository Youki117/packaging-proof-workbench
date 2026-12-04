import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { inspectLines, resolveProofCategory, rotateBox } from './review.mjs';
import { chooseEvidenceChecks, evidenceFinding, evidenceTargets, formulaCoversModelIssue, retainedReviewIssues, reviewSections } from './agent.mjs';
import { AGENT_REVISION, evaluatePageFormula, rereadDetail, runPatentReviewForProject, runVisionPreflight, syncProjectReviewCategory, verifyCopyFindings } from './preflight-engine.mjs';
import { refineProofLines } from './proof-ocr.mjs';

const cropScript = fileURLToPath(new URL('./job_crop.py', import.meta.url));
const ocrRevision = 8;
const cropRevision = 2;

export function runInWorker(input, { signal, checkpoint }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: input });
    const cancel = () => { void worker.terminate(); };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    worker.on('message', message => {
      if (signal.aborted) return;
      if (message.error) reject(Error(message.error));
      else if (message.finished) resolve(message.project);
      else {
        try { checkpoint(message); }
        catch (error) { reject(error); cancel(); }
      }
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      signal.removeEventListener('abort', cancel);
      reject(Error(signal.aborted ? '任务已暂停，将在重启后恢复。' : '审查进程提前退出（' + code + '）。'));
    });
  });
}

// The review engine requests some crops synchronously. Run it in a worker so
// image decoding never blocks the HTTP server which supplies its own tools.
export function imageTools(bytes, api, python) {
  const preferred = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'PackagingProofWorkbench', 'ocr', 'Scripts', 'python.exe');
  python ||= process.env.PACKAGING_OCR_PYTHON || (preferred && existsSync(preferred) ? preferred : 'python');
  function crop(box, rotate, zoom, limit, format) {
    const result = spawnSync(python, [cropScript, JSON.stringify([box, rotate, zoom, limit, format])],
      { input: bytes, timeout: 20_000, maxBuffer: 26 * 1024 * 1024, windowsHide: true });
    if (result.error?.code === 'ETIMEDOUT') throw Error('裁取原图区域超时。');
    if (result.error) throw Error('裁图进程无法运行（' + result.error.code + '），请检查本机 Python 设置。');
    if (result.status !== 0) {
      const diagnostic = result.stderr.toString();
      if (diagnostic.includes("No module named 'PIL'")) throw Error('裁图所用的 Python 缺少 Pillow 组件。');
      if (diagnostic.includes('DecompressionBomb')) throw Error('原图像素过多，请提供较小的清晰稿件。');
      throw Error('无法解码并裁取原图区域，请检查稿件是否完整。');
    }
    if (!result.stdout.length) return null;
    const end = result.stdout.indexOf(10);
    return { box: JSON.parse(result.stdout.subarray(0, end)), bytes: result.stdout.subarray(end + 1) };
  }
  return {
    cropPhoto(box, rotate = false, zoom = 1) {
      const value = crop(box, rotate, zoom, 1500, 'JPEG');
      return value ? 'data:image/jpeg;base64,' + value.bytes.toString('base64') : undefined;
    },
    async recognizeRegion(box, { zoom = 2, windows = false, rotate = false, signal } = {}) {
      const region = crop(box, rotate, zoom, 2400, 'PNG');
      if (!region) return { lines: [] };
      const result = await api('/api/ocr' + (windows ? '?engine=windows' : ''), region.bytes, signal);
      const [x, y, w, h] = region.box;
      const place = inner => {
        const [a, b, c, d] = rotate ? rotateBox(inner) : inner;
        return [x + a * w, y + b * h, c * w, d * h];
      };
      return { ...result, lines: result.lines.map(line => ({
        ...line, box: place(line.box), rotation: rotate !== (line.rotation === 180) ? 180 : undefined,
        words: line.words?.map(word => ({ ...word, box: place(word.box) })),
        alternateWords: line.alternateWords?.map(word => ({ ...word, box: place(word.box) }))
      })) };
    }
  };
}

function upsertFindings(project, findings) {
  const known = new Map(project.issues.map(issue => [issue.id, issue]));
  for (const item of findings) {
    const existing = known.get(item.id);
    if (existing) Object.assign(existing, item);
    else {
      const issue = { number: (project.nextNumber ?? 1), status: 'pending', note: '', ...item };
      project.nextNumber = issue.number + 1;
      project.issues.push(issue);
      known.set(issue.id, issue);
    }
  }
}

async function processJob({ origin, dbPath, job, python }, notify) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw Error('后台工具地址必须是本机工作台。');
  async function api(path, body, signal) {
    const result = await fetch(new URL(path, url), {
      method: body == null ? 'GET' : 'POST',
      headers: { origin: url.origin, 'x-review-client': 'workbench' },
      body, redirect: 'error', signal: signal ?? AbortSignal.timeout(150_000)
    });
    const data = await result.json();
    if (!result.ok) throw Error(data.error || '本机工具失败（' + result.status + '）。');
    return data;
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000');
  const read = key => Buffer.from(db.prepare('SELECT data FROM assets WHERE job=? AND key=?').get(job.id, key).data);
  const store = (key, bytes) => db.prepare('INSERT OR REPLACE INTO assets(job,key,data) VALUES(?,?,?)').run(job.id, key, bytes);
  const project = job.project;
  project.errors = [];
  project.attention = [];
  function update(stage, message, done = 0, total = project.pages.length) {
    notify({ project, progress: { stage, message, done, total } });
  }
  try {
    const { proofs, formula } = job.materials;
    for (const [index, asset] of proofs.entries()) {
      if (project.pages.some(page => page.inputKey === asset.key)) continue;
      update('import', '正在准备原稿 ' + asset.name, index, proofs.length);
      if (asset.type === 'application/pdf') {
        const { pages } = await api('/api/pdf', read(asset.key));
        if (!pages?.length || pages.length + project.pages.length > 16) throw Error('每项任务最多支持 16 个版面。');
        for (const [n, encoded] of pages.entries()) {
          const id = 'p' + (index + 1) + '-' + (n + 1);
          store(id, Buffer.from(encoded, 'base64'));
          project.pages.push({ id, label: asset.name + ' · ' + (n + 1), inputKey: asset.key, assetKey: id, type: 'image/png', ocr: 'waiting' });
        }
      } else {
        if (project.pages.length >= 16) throw Error('每项任务最多支持 16 个版面。');
        project.pages.push({ id: 'p' + (index + 1) + '-1', label: asset.name, inputKey: asset.key, assetKey: asset.key, type: asset.type, ocr: 'waiting' });
      }
      update('import', '已准备 ' + asset.name, index + 1, proofs.length);
    }
    if (formula && !project.formula) {
      try {
        update('formula', '正在读取配方 ' + formula.name);
        const data = await api('/api/formula', read(formula.key));
        project.formula = { name: formula.name, ...data };
      } catch (error) { project.errors.push('配方读取失败：' + error.message); }
    }
    for (const [n, page] of project.pages.entries()) {
      if (page.ocr === 'blank' || page.ocr === 'done' && page.ocrRefined === cropRevision) continue;
      update('ocr', '正在识别 ' + page.label, n);
      try {
        const bytes = read(page.assetKey);
        const { lines, engine } = page.ocr === 'done' && page.lines?.length
          ? { lines: page.lines, engine: page.ocrEngine } : await api('/api/ocr', bytes);
        const previousLines = page.ocr === 'done' && JSON.stringify(lines);
        const { recognizeRegion } = imageTools(bytes, api, python);
        page.ocrWarnings = await refineProofLines(lines, job.category, recognizeRegion);
        if (previousLines && previousLines !== JSON.stringify(lines)) delete project.reviewCategory;
        page.lines = lines;
        page.ocr = lines.length ? 'done' : 'blank';
        page.ocrRefined = page.ocrWarnings.length ? null : cropRevision;
        page.ocrRevision = ocrRevision;
        page.ocrEngine = engine;
        delete page.ocrError;
      } catch (error) { page.ocr = 'failed'; page.ocrError = error.message; }
      update('ocr', page.label + ' · ' + page.ocr, n + 1);
    }
    const category = resolveProofCategory(project.pages.flatMap(p => p.lines ?? []), job.category);
    syncProjectReviewCategory(project, category);
    let config = {};
    const actionable = category === 'food' || category === 'pet';
    if (!actionable) project.attention.push('品类专项待确认。请指定普通食品或宠物饲料，以补做适用的专项检查。');
    else {
      try { config = await api('/api/ai'); }
      catch (error) { project.errors.push('读取模型状态失败：' + error.message); }
    }
    const remote = config.vision ? config.visionRemote : config.remote;
    const destination = config.vision ? config.visionDestination : config.destination;
    const consent = !remote || job.allowRemote && (!project.allowedDestination || project.allowedDestination === destination);
    if (remote && consent) project.allowedDestination = destination;
    if (actionable && !config.available) project.attention.push('模型不可用，本轮仅保留本地检查。');
    if (!consent) project.attention.push('尚未授权向当前远程模型提交稿件。');
    for (const [n, page] of project.pages.entries()) {
      update('review', '正在核对 ' + page.label, n);
      if (page.ocr !== 'done' || page.agentRevision === AGENT_REVISION && !page.aiFailure) continue;
      const local = inspectLines(page.lines, page.id, { category }).filter(issue => actionable || issue.type === 'copy');
      upsertFindings(project, local.map(issue => ({ ...issue, id: 'ocr' + ocrRevision + '-' + (page.ocrEngine === 'Windows OCR' ? 'winrt' : 'paddle') + '-' + issue.id })));
      if (!actionable) continue;
      try {
        let findings = [], readings = [], catalogIssues = [], verified = [], clearedCatalog = new Set(), clearedCopy = new Set();
        const failures = [];
        if (config.available && consent) {
          const tools = imageTools(read(page.assetKey), api, python);
          if (config.vision) {
            const visual = await runVisionPreflight({
              page, formula: project.formula, projectIssues: project.issues, category, allowRemote: !!remote && consent,
              deps: { ...tools, callApi: api }, onCheckpoint: () => update('review', '已保存当前版面的工具进度', n),
              onProgress: message => update('review', message, n)
            });
            ({ findings, readings, catalogIssues, verified, clearedCatalog, clearedCopy } = visual);
            failures.push(...visual.failures);
            page.agentTrace = visual.trace;
          } else {
            const result = await api('/api/ai', JSON.stringify({ lines: page.lines, agent: true, category, allowRemote: !!remote && consent }));
            ({ findings } = await verifyCopyFindings(result.findings));
            const checks = result.checks ?? chooseEvidenceChecks(evidenceTargets(page.lines));
            for (const check of checks) readings.push(await rereadDetail({ ...tools, lines: page.lines, check }));
            if (readings.some(r => r.readings.some(t => t.error && !t.optional))) failures.push('局部复读失败。');
          }
        }
        page.evidenceChecks = readings;
        const formulaResult = evaluatePageFormula(page, project.formula, project.issues, ocrRevision);
        const checkedBlocks = reviewSections(page.lines, category === 'pet').filter(s => page.agentRun?.catalogRows?.[s.id]?.length);
        project.issues = retainedReviewIssues(project.issues, page.id, readings, clearedCatalog, clearedCopy, checkedBlocks)
          .filter(issue => !formulaResult.staleIds.has(issue.id));
        upsertFindings(project, [...readings.map(r => evidenceFinding(r, page.id)).filter(Boolean), ...catalogIssues, ...verified, ...formulaResult.findings,
          ...findings.filter(f => !formulaCoversModelIssue(f, formulaResult.findings)).map(({ key, ...f }) => ({ ...f, id: page.id + '-ai-' + key, pageId: page.id, source: 'ai' }))]);
        if (failures.length) throw Error(failures.join(' '));
        if (config.available && consent) { page.agentRevision = AGENT_REVISION; delete page.aiFailure; }
      } catch (error) { page.aiFailure = error.message; }
      update('review', '已保存 ' + page.label, n + 1);
    }
    for (const page of project.pages) {
      if (page.ocrError || page.aiFailure) project.errors.push(page.label + '：' + (page.ocrError || page.aiFailure));
      if (page.ocr === 'blank') project.attention.push(page.label + ' 未识别到文字，请补充可读原稿。');
      for (const warning of page.ocrWarnings ?? []) project.attention.push(page.label + '：' + warning);
    }
    if (actionable) {
      try {
        project.patentRegister = await api('/patent-register.json');
        const { patentReview, kept, findings } = runPatentReviewForProject({ pages: project.pages, issues: project.issues, registry: project.patentRegister });
        project.patentReview = patentReview;
        project.issues = kept;
        upsertFindings(project, findings);
      } catch (error) { project.errors.push('本地专利查证失败：' + error.message); }
    }
    return project;
  } finally { db.close(); }
}

if (!isMainThread && workerData?.job) {
  try { parentPort.postMessage({ finished: true, project: await processJob(workerData, update => parentPort.postMessage(update)) }); }
  catch (error) { parentPort.postMessage({ error: error.message }); }
}
