import test from 'node:test';
import assert from 'node:assert/strict';
import { createRevision, linkRevisionPages, revisionEvidence } from './web/revisions.mjs';
import { deserializeProjectBundle, serializeProjectBundle } from './web/storage.mjs';

const proofPage = (id, label, weight, offset = 0) => ({
  id, label, ocr: 'done',
  lines: [
    { text: '产品名称 示例包装', box: [.2, .25 + offset, .3, .03] },
    { text: `净含量 ${weight}g`, box: [.2, .35 + offset, .22, .03] },
    { text: '保存条件 阴凉干燥', box: [.2, .45 + offset, .3, .03] }
  ]
});
const issue = (number, status) => ({
  id: `issue-${number}`, pageId: 'front', number, title: '修正净含量', status,
  quote: '净含量 50g', reason: '请按确认的净含量修改', boxes: [[.2, .35, .22, .03]]
});

test('revision uses two consistent nearby anchors and abstains when renamed pages are ambiguous', () => {
  const previous = { id: 'v1', name: '测试稿', pages: [proofPage('front', '正面.png', 50), proofPage('back', '背面.png', 50)],
    issues: [issue(15, 'accepted'), issue(16, 'dismissed'), issue(17, 'followup')] };
  const revised = proofPage('new-front', '正面新版.png', 60, .02);
  const other = { ...proofPage('new-back', '背面新版.png', 50), lines: [] };
  const revision = createRevision(previous, [revised, other], 2);
  assert.deepEqual(revision.items.map(item => item.number), ['15', '17']);
  const [item] = revision.items;
  assert.equal(item.targetPageId, null);
  linkRevisionPages(revision, [revised, { ...revised, id: 'duplicate' }]);
  assert.equal(item.targetPageId, null);
  linkRevisionPages(revision, [revised, other]);
  assert.equal(item.targetPageId, 'new-front');
  const changed = revisionEvidence(item, revised);
  assert.equal(changed.state, 'changed-text');
  assert.match(changed.text, /60g/);
  assert.ok(Math.abs(changed.box[1] - .37) < 1e-8);
  assert.equal(revisionEvidence(item, proofPage('new-front', '正面新版.png', 50, .02)).state, 'old-text');
  assert.equal(revisionEvidence(item, { ...revised, lines: revised.lines.slice(0, 2) }).state, 'manual');
});

test('subsequent drafts carry unresolved original decisions and retain review data in project backups', async () => {
  const original = { id: 'v1', name: '测试稿', pages: [proofPage('front', '正面.png', 50)],
    issues: [issue(15, 'accepted'), issue(17, 'followup')] };
  const pages = [proofPage('v2-front', '正面修改.png', 60)];
  const second = { id: 'v2', name: original.name, pages, issues: [], revision: createRevision(original, pages, 2) };
  second.revision.items[0].decision = 'verified';
  Object.assign(second.revision.items[1], { decision: 'followup', crop: 'data:image/jpeg;base64,AQID' });
  const { revision, revisionKey } = deserializeProjectBundle(await serializeProjectBundle(second));
  assert.equal(revisionKey, 'v2');
  assert.equal(revision.previousId, 'v1');
  assert.equal(revision.items[0].decision, 'verified');
  const third = createRevision({ ...second, revision, revisionKey }, [{ id: 'v3-front', label: '正面再次修改.png' }], 3);
  assert.equal(third.number, 3);
  assert.equal(third.previousId, 'v2');
  assert.equal(third.groupId, 'v1');
  assert.equal(third.items.length, 1);
  assert.equal(third.items[0].originVersion, 1);
  assert.equal(third.items[0].crop, 'data:image/jpeg;base64,AQID');
  assert.equal(third.items[0].decision, 'pending');
  assert.equal(third.items[0].targetPageId, 'v3-front');
});
