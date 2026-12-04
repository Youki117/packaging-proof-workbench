export function wrapCaption(text, availableWidth, measure) {
  const lines = [];
  for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
    let line = '';
    for (const character of paragraph) {
      if (line && measure(line + character) > availableWidth) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
    lines.push(line);
  }
  return lines;
}

export function blankMap(pixels, width, height) {
  const stride = width + 1;
  const ink = new Uint32Array(stride * (height + 1));
  const previousRow = new Uint8Array(width);
  for (let y = 0; y < height; y++) {
    let row = 0;
    let leftLevel = 255;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const level = Math.min(pixels[i], pixels[i + 1], pixels[i + 2]);
      const edge = (x > 0 && Math.abs(level - leftLevel) >= 8) || (y > 0 && Math.abs(level - previousRow[x]) >= 8);
      if (level < 235 || edge) row++;
      ink[(y + 1) * stride + x + 1] = row + ink[y * stride + x + 1];
      previousRow[x] = level;
      leftLevel = level;
    }
  }
  return (left, top, right, bottom) => {
    const x1 = Math.floor(left * width);
    const y1 = Math.floor(top * height);
    const x2 = Math.ceil(right * width);
    const y2 = Math.ceil(bottom * height);
    return ink[y2 * stride + x2] - ink[y2 * stride + x1] - ink[y1 * stride + x2] + ink[y1 * stride + x1] === 0;
  };
}

const overlaps = ([x, y, w, h], [left, top, width, height], gap) =>
  x < left + width + gap && x + w > left - gap && y < top + height + gap && y + h > top - gap;

export function placeCaptions({ captions, width, height, blocked, isBlank, font, lineHeight, measure }) {
  const placed = [];
  const remaining = [];
  const padding = Math.ceil(font * .55);
  const margin = Math.ceil(font * .4);
  const step = Math.max(4, Math.floor(font * .55));
  const reach = Math.min(width, height) * .18;
  const obstacles = [...blocked];
  for (const caption of captions) {
    const [ax, ay, aw, ah] = caption.anchor;
    let best = null;
    for (const fraction of [.16, .23, .29]) {
      const maxWidth = Math.floor(width * fraction) - 2 * padding;
      if (maxWidth < font * 5) continue;
      const lines = wrapCaption(caption.text, maxWidth, measure);
      if (lines.length > 6) continue;
      const w = Math.ceil(Math.max(...lines.map(measure))) + 2 * padding;
      const h = lines.length * lineHeight + 2 * padding;
      const minX = Math.ceil(Math.max(margin, ax - w - reach));
      const minY = Math.ceil(Math.max(margin, ay - h - reach));
      const maxX = Math.min(width - w - margin, ax + aw + reach);
      const maxY = Math.min(height - h - margin, ay + ah + reach);
      for (let y = minY; y <= maxY; y += step) {
        for (let x = minX; x <= maxX; x += step) {
          const dx = Math.max(ax - x - w, x - ax - aw, 0);
          const dy = Math.max(ay - y - h, y - ay - ah, 0);
          const distance = Math.hypot(dx, dy);
          const score = distance + lines.length * font * .4;
          if (distance > reach || (best && score >= best.score)) continue;
          const box = [x, y, w, h];
          if (!isBlank((x - margin) / width, (y - margin) / height,
            (x + w + margin) / width, (y + h + margin) / height)) continue;
          if (obstacles.some(obstacle => overlaps(box, obstacle, margin))) continue;
          best = { ...caption, box, padding, lines, score };
        }
      }
    }
    if (best) {
      obstacles.push(best.box);
      placed.push(best);
    } else {
      remaining.push(caption);
    }
  }
  return { placed, remaining };
}
