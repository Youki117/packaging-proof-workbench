import { annotationBoxes, bounds, conclusion, issueNumber } from '../review.mjs';

const compact = text => String(text ?? '').normalize('NFC').replace(/\s+/gu, '');
const center = ([x, y, w, h]) => [x + w / 2, y + h / 2];
const distance = (a, b) => Math.hypot(...center(a).map((value, axis) => value - center(b)[axis]));
const safeBox = box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
  && box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0
  && box[0] + box[2] <= 1.00001 && box[1] + box[3] <= 1.00001;

function coversLine(box, line) {
  const [x, y, w, h] = box;
  const [left, top, width, height] = line;
  return Math.min(x + w, left + width) - Math.max(x, left) >= Math.min(w, width) * .35
    && Math.min(y + h, top + height) - Math.max(y, top) >= Math.min(h, height) * .5;
}

const pageLines = page => (page?.lines ?? []).filter(line => line && safeBox(line.box) && compact(line.text));
const localText = (lines, box) => lines.filter(line => coversLine(box, line.box)).map(line => line.text).join('\n');
export const revisionGroup = project => project.revision?.groupId ?? project.revisionKey ?? project.id;

export function revisionCropBox([x, y, width, height]) {
  const dx = Math.max(.018, width * .2);
  const dy = Math.max(.025, height * .35);
  const left = Math.max(0, x - dx);
  const top = Math.max(0, y - dy);
  return [left, top, Math.min(1, x + width + dx) - left, Math.min(1, y + height + dy) - top];
}

export function createRevision(previous, pages, number) {
  const linkPage = label => {
    const matches = pages.filter(page => page.label === label);
    if (matches.length === 1 && previous.pages.filter(page => page.label === label).length === 1) return matches[0].id;
    if (previous.pages.length === 1 && pages.length === 1) return pages[0].id;
    return null;
  };
  const carried = (previous.revision?.items ?? []).filter(item => item.decision !== 'verified').map(item => {
    const page = previous.pages.find(page => page.id === item.targetPageId);
    return { ...item, targetPageId: linkPage(page?.label ?? item.pageLabel), targetBox: null, decision: 'pending' };
  });
  const fresh = previous.issues.filter(issue => ['accepted', 'followup'].includes(issue.status)).map(issue => {
    const page = previous.pages.find(page => page.id === issue.pageId);
    const boxes = annotationBoxes(issue).filter(safeBox);
    const box = boxes.length ? bounds(boxes.map(box => ({ box }))) : null;
    const lines = pageLines(page);
    const anchors = box ? lines.filter(line => !coversLine(box, line.box) && distance(line.box, box) <= .3
      && compact(line.text).length >= 4 && lines.filter(other => compact(other.text) === compact(line.text)).length === 1)
      .sort((a, b) => distance(a.box, box) - distance(b.box, box)).slice(0, 5)
      .map(({ text, box }) => ({ text, box })) : [];
    return {
      id: crypto.randomUUID(),
      originVersion: previous.revision?.number ?? 1,
      originPageId: page?.id ?? null,
      pageLabel: page?.label ?? '版面未知',
      number: issueNumber(issue),
      title: issue.title ?? '',
      advice: conclusion(issue),
      quote: issue.quote ?? '',
      beforeText: box ? localText(lines, box) : '',
      box, anchors,
      targetPageId: linkPage(page?.label),
      targetBox: null,
      decision: 'pending'
    };
  });
  return {
    groupId: revisionGroup(previous),
    previousId: previous.revisionKey ?? previous.id,
    previousName: previous.name,
    number,
    items: [...carried, ...fresh]
  };
}

function projectBox(item, lines) {
  // shortcut: align by nearby text translation, add scaling or rotation once those layouts have validated examples.
  const offsets = item.anchors.flatMap(anchor => {
    const matches = lines.filter(line => compact(line.text) === compact(anchor.text));
    if (matches.length !== 1 || distance(anchor.box, matches[0].box) > .16) return [];
    const [x, y] = center(matches[0].box);
    const [oldX, oldY] = center(anchor.box);
    return [[x - oldX, y - oldY]];
  });
  const agreement = offsets.map(([x, y]) => offsets.filter(([otherX, otherY]) =>
    Math.hypot(x - otherX, y - otherY) <= .02)).sort((a, b) => b.length - a.length)[0];
  if (!agreement || agreement.length < 2 || agreement.length <= offsets.length / 2) return null;
  const [x, y, w, h] = item.box;
  const [dx, dy] = agreement[0];
  const moved = [x + dx, y + dy, w, h];
  return safeBox(moved) ? moved : null;
}

export function linkRevisionPages(revision, pages) {
  if (!revision || pages.some(page => ['waiting', 'running'].includes(page.ocr))) return;
  for (const item of revision.items) {
    if (item.targetPageId || !item.box) continue;
    const matches = pages.filter(page => projectBox(item, pageLines(page)));
    if (matches.length === 1) item.targetPageId = matches[0].id;
  }
}

export function revisionEvidence(item, page) {
  if (!page) return { state: 'select-page', box: null, text: '' };
  const lines = pageLines(page);
  const aligned = item.targetBox ?? (item.box && projectBox(item, lines));
  const quote = compact(item.quote);
  const matching = quote.length >= 3 ? lines.filter(line => compact(line.text).includes(quote)) : [];
  if (aligned && matching.some(line => coversLine(aligned, line.box))) {
    return { state: 'old-text', box: aligned, text: localText(lines, aligned) };
  }
  if (!item.targetBox && matching.length === 1) {
    return { state: 'old-text-on-page', box: matching[0].box, text: matching[0].text };
  }
  const text = aligned ? localText(lines, aligned) : '';
  if (text && compact(item.beforeText) && compact(item.beforeText) !== compact(text)) {
    return { state: 'changed-text', box: aligned, text };
  }
  return { state: 'manual', box: aligned ?? item.box, text };
}

export function restoreRevision(source, pages) {
  if (!source || !Number.isSafeInteger(source.number) || source.number < 2 || !Array.isArray(source.items)
    || typeof source.groupId !== 'string' || typeof source.previousId !== 'string') return undefined;
  const optionalBox = box => safeBox(box) ? box : null;
  const items = source.items.filter(item => typeof item?.id === 'string').map(item => ({
    id: item.id,
    originVersion: Number.isSafeInteger(item.originVersion) ? item.originVersion : 1,
    originPageId: typeof item.originPageId === 'string' ? item.originPageId : null,
    pageLabel: String(item.pageLabel ?? ''),
    number: String(item.number ?? ''),
    title: String(item.title ?? ''),
    advice: String(item.advice ?? ''),
    quote: String(item.quote ?? ''),
    beforeText: String(item.beforeText ?? ''),
    box: optionalBox(item.box),
    anchors: Array.isArray(item.anchors) ? item.anchors.filter(anchor => safeBox(anchor?.box)
      && typeof anchor.text === 'string').slice(0, 5).map(({ text, box }) => ({ text, box })) : [],
    crop: typeof item.crop === 'string' && item.crop.length <= 500000
      && /^data:image\/jpeg;base64,[a-z0-9+/]+=*$/i.test(item.crop) ? item.crop : undefined,
    targetPageId: pages.some(page => page.id === item.targetPageId) ? item.targetPageId : null,
    targetBox: optionalBox(item.targetBox),
    decision: ['verified', 'followup'].includes(item.decision) ? item.decision : 'pending'
  }));
  return { number: source.number, groupId: source.groupId, previousId: source.previousId,
    previousName: String(source.previousName ?? ''), items };
}
