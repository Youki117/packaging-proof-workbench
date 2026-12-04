import test from 'node:test';
import assert from 'node:assert/strict';
import { base64ToBytes, dataUrlToBlob } from './web/utils.mjs';
import { createReviewFeedback, deserializeProjectBundle, reviewFeedbackState, savedReviewFeedback } from './web/storage.mjs';

test('base64ToBytes works even without Uint8Array.fromBase64 and decodes data URLs cleanly', async () => {
  const raw = Buffer.from('hello packaging workbench').toString('base64');
  const bytes = base64ToBytes(raw);
  assert.equal(Buffer.from(bytes).toString('utf8'), 'hello packaging workbench');

  const original = Uint8Array.fromBase64;
  Uint8Array.fromBase64 = undefined;
  try {
    const fallbackBytes = base64ToBytes(raw);
    assert.equal(Buffer.from(fallbackBytes).toString('utf8'), 'hello packaging workbench');
  } finally {
    Uint8Array.fromBase64 = original;
  }

  const blob = dataUrlToBlob(`data:image/png;base64,${raw}`);
  assert.equal(blob.type, 'image/png');
  assert.equal(await blob.text(), 'hello packaging workbench');
});

test('deserializeProjectBundle restores multi-project fields, Set state and binary page blobs', async () => {
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const bundle = JSON.stringify({
    schema: 'packaging-workbench.v1',
    project: {
      name: '普通食品实测稿',
      category: 'food',
      issues: [{ id: 'i1', status: 'accepted', title: '核对单位', note: '改为 g' }],
      pages: [{
        id: 'p1',
        label: 'front.png',
        ocr: 'done',
        dataUrl: `data:image/png;base64,${pngB64}`,
        agentRun: { revision: 5, state: 'complete', history: [], clearedCatalog: ['c1'] }
      }]
    }
  });
  const restored = deserializeProjectBundle(bundle);
  assert.equal(restored.sample, false);
  assert.equal(restored.name, '普通食品实测稿');
  assert.equal(restored.category, 'food');
  assert.equal(restored.pages[0].file instanceof Blob, true);
  assert.equal(restored.pages[0].agentRun.clearedCatalog instanceof Set, true);
  assert.equal(restored.pages[0].agentRun.clearedCatalog.has('c1'), true);
  assert.throws(() => deserializeProjectBundle('{"schema":"other"}'), /不是有效/);
});

test('review feedback retains original evidence and snapshots the human changes', () => {
  const page = { id: 'p1', label: '背标', ocrEngine: 'PP-OCRv6', ocrRevision: 8, agentRevision: 5 };
  const project = { id: 'p', name: '审查稿', reviewCategory: 'pet', pages: [page] };
  const issue = {
    id: 'i15', number: 15, pageId: 'p1', source: 'ai', status: 'pending',
    quote: '净含量50g', reason: '机器给出的修改理由', boxes: [[.1, .2, .3, .4]]
  };
  const before = reviewFeedbackState(issue);
  issue.boxes[0][0] = .2;
  issue.conclusion = '人工核实后的修改理由';
  issue.humanBox = true;
  issue.status = 'accepted';

  const entry = createReviewFeedback(project, issue, 'change-decision', { before, workbenchVersion: '0.5.0' });
  assert.deepEqual(entry.originalSuggestion, { source: 'ai', reason: '机器给出的修改理由' });
  assert.equal(entry.issue.number, 15);
  assert.equal(entry.issue.quote, '净含量50g');
  assert.equal(entry.project.category, 'pet');
  assert.equal(entry.page.ocrRevision, 8);
  assert.equal(entry.workbenchVersion, '0.5.0');
  assert.deepEqual(entry.before, {
    status: 'pending', conclusion: '机器给出的修改理由', boxes: [[.1, .2, .3, .4]], humanBox: false
  });
  assert.deepEqual(entry.after, {
    status: 'accepted', conclusion: '人工核实后的修改理由', boxes: [[.2, .2, .3, .4]], humanBox: true
  });
});

test('saved review feedback identifies historical human outcomes without guessing their date or version', () => {
  const project = {
    id: 'old', issues: [
      { id: 'untouched', status: 'pending', reason: '机器建议' },
      { id: 'edited', status: 'pending', reason: '机器建议', conclusion: '' },
      { id: 'dismissed', status: 'dismissed', reason: '机器疑点' },
      { id: 'manual', type: 'manual', status: 'followup', note: '补充查证项' }
    ]
  };
  const entries = savedReviewFeedback(project);
  assert.deepEqual(entries.map(({ issue }) => issue.id), ['edited', 'dismissed', 'manual']);
  assert.ok(entries.every(entry => entry.action === 'legacy-snapshot' && entry.before === null
    && entry.occurredAt === null && entry.workbenchVersion === null));
  assert.equal(entries[0].after.conclusion, '');
  assert.equal(entries[2].originalSuggestion, null);
});
