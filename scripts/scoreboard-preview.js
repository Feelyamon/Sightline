'use strict';
// Developer-only. No input hooks or screen capture. Supply word boxes from two
// independent OCR passes on a cropped scoreboard and calibrated name columns.
function scoreboardPreview(self, columns) {
  let complete = false, previous = null, attempts = 0, last = -Infinity;
  return (time, words) => {
    if (complete || attempts >= 3 || time - last < 750) return null;
    attempts++;
    last = time;
    const groups = columns.map(([left,right]) => words
      .filter(w => w.x >= left && w.x + w.width <= right)
      .sort((a,b) => a.y - b.y)
      .map(w => w.text.normalize('NFC').trim()).filter(Boolean));
    const unique = groups.filter(g => g.includes(self));
    if (groups.length !== 2 || unique.length !== 1 || groups.some(g => g.length < 2)) {
      previous = null;
      return null;
    }
    const current = new Map();
    for (const group of groups) for (const name of group)
      current.set(name, current.has(name) ? null : group === unique[0] ? 'ally' : 'enemy');
    const matches = [...current].filter(([name,side]) => side && previous?.get(name) === side);
    previous = current;
    if (!matches.some(([name]) => name === self) || !matches.some(([,s]) => s === 'enemy')) return null;
    complete = true;
    return Object.fromEntries(matches);
  };
}
module.exports = {scoreboardPreview};
