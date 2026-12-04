import { inspectLines, resolveProofCategory, refineIngredient } from './review.mjs';
import { mergeRotatedLines } from './agent.mjs';

async function recoverRotatedIngredients(lines, recognize) {
  const rotated = lines.filter(line => line.rotation === 180);
  if (rotated.some(line => /添加剂组成/.test(line.text))) return;
  const anchor = rotated.filter(line => /CFU\s*\/\s*g/i.test(line.text)).sort((a, b) => b.box[2] - a.box[2])[0];
  if (!anchor) return;
  const [x, y, w, h] = anchor.box;
  const left = Math.max(0, x - h * 2);
  const top = Math.max(0, y - h * 4.5);
  const right = Math.min(1, x + w + h * 2);
  const bottom = Math.min(1, y + h * 4.5);
  const { lines: rescanned } = await recognize([left, top, right - left, bottom - top], { rotate: true });
  if (!rescanned.some(line => line.rotation === 180 && /添加剂组成/.test(line.text))) return;
  const merged = mergeRotatedLines(lines, rescanned);
  if (inspectLines(merged, 'rotate').some(issue => issue.title === '核对添加剂组成' && issue.lineIndexes.length > 1)) {
    lines.splice(0, lines.length, ...merged);
  }
}

async function refinePage(lines, candidates, recognize) {
  if (!candidates.length) return;
  for (const { box: [left, top, width, height], lineIndexes } of candidates) {
    const padding = lines[lineIndexes[0]].box[3] * .35;
    const x = Math.max(0, left - padding);
    const y = Math.max(0, top - padding);
    const region = [x, y, Math.min(1, left + width + padding) - x, Math.min(1, top + height + padding) - y];
    const { lines: reread } = await recognize(region);
    const refined = refineIngredient(lineIndexes.map(index => lines[index]), reread);
    lineIndexes.forEach((index, i) => { lines[index] = refined[i]; });
  }
}

export async function refineProofLines(lines, category, recognize) {
  const warnings = [];
  try { await recoverRotatedIngredients(lines, recognize); }
  catch (error) { warnings.push('倒置配料区复读失败：' + error.message); }
  const resolved = resolveProofCategory(lines, category);
  const candidates = inspectLines(lines, 'proof', {category: resolved})
    .filter(issue => issue.lineIndexes && lines[issue.lineIndexes[0]].rotation !== 180);
  try { await refinePage(lines, candidates, recognize); }
  catch (error) { warnings.push('配料区复读失败：' + error.message); }
  return warnings;
}
