'use strict';
// node scripts/replay-log.js <log.txt> [nickname] — offline, no DB, no chat bodies.
const { readFileSync } = require('node:fs');
const { BattleState } = require('../src/main/battle-state');

function replay(text, self = '') {
  const battle = new BattleState(self);
  const changes = [];
  let previous = 0;
  let lines = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+):([0-5]\d)\s*(.+)$/.exec(line.trim());
    if (!m) {
      if (lines && line.trim()) break; // ignore commentary appended after the log
      continue;
    }
    const time = Number(m[1]) * 60 + Number(m[2]);
    const chat = /^\[(Команда|Отряд|Team|Squad)\]\s*([^:]+):/i.exec(m[3]);
    if (chat) battle.ingestChat({mode:chat[1], sender:chat[2]});
    else battle.ingest({msg:m[3], time});
    lines++;
    const known = battle.snapshot().players.filter(p => p.team !== 'unknown').length;
    if (known !== previous) changes.push({time, known});
    previous = known;
  }
  return { lines, changes, players:battle.snapshot().players, eligible:battle.canRecord() };
}
module.exports = { replay };
if (require.main === module) {
  const result = replay(readFileSync(process.argv[2], 'utf8'), process.argv[3]);
  console.log({lines:result.lines, changes:result.changes, eligible:result.eligible});
  console.table(result.players.map(p => ({
    nick:p.nick, team:p.team, status:p.status, kills:p.kills, deaths:p.deaths,
    vehicles:p.vehicleSummary.map(v => v.label + ' · У: ' + v.kills).join(', ')
  })));
}
