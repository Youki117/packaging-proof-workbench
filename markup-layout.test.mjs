import test from 'node:test';
import assert from 'node:assert/strict';
import { blankMap, placeCaptions, wrapCaption } from './web/markup-layout.mjs';

test('closest available space avoids artwork, OCR boxes and previous callouts', () => {
  const width = 600;
  const height = 460;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 110; y < 260; y++) {
    for (let x = 100; x < 295; x++) pixels[(y * width + x) * 4 + 1] = 80;
  }
  pixels[(50 * width + 50) * 4] = 242;
  const isBlank = blankMap(pixels, width, height);
  assert.equal(isBlank(49 / width, 49 / height, 52 / width, 52 / height), false);
  const anchor = [260, 168, 48, 33];
  const text = '15 修改单位';
  const blocked = [anchor, [315, 155, 22, 55]];
  const { placed, remaining } = placeCaptions({ captions: [{ anchor, text }, { anchor, text: '16 核对用量' },
    { anchor, text: '一段放不进任何近处空白的很长回稿意见'.repeat(30) }],
    width, height, blocked, isBlank, font: 14, lineHeight: 19, measure: line => line.length * 12 });
  assert.equal(placed.length, 2);
  assert.equal(remaining.length, 1);
  for (const { box: [x, y, w, h] } of placed) assert.equal(isBlank(x / width, y / height, (x + w) / width, (y + h) / height), true);
  const [[x, y, w, h], [left, top, ww, hh]] = placed.map(entry => entry.box);
  assert.ok(x + w <= left || left + ww <= x || y + h <= top || top + hh <= y);
  for (const { box: [x, y, w, h] } of placed) {
    assert.ok(blocked.every(([bx, by, bw, bh]) => x + w <= bx || bx + bw <= x || y + h <= by || by + bh <= y));
    assert.ok(Math.hypot(Math.max(260 - x - w, x - 308, 0), Math.max(168 - y - h, y - 201, 0)) < 40);
  }
  assert.deepEqual(wrapCaption('一二三\n四五六', 24, line => line.length * 12), ['一二', '三', '四五', '六']);
});
