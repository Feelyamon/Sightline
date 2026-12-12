'use strict';

// Decorate the renderer's copy only. Never feed an OCR result into DB or sync.
function tabView(snapshot, rows, status) {
  const view={...snapshot,tabStatus:status};
  if (!rows.length) return view;
  const key=s=>s.normalize('NFC').trim().toLowerCase()
    .replace(/^(?:\[[^\]\s]+\]|([=*^.\-])[^\s]+?\1)\s+/u,'').replace(/^⋇/,'');
  const used=new Set();
  const players=snapshot.players.map(p=>({...p}));
  const extras=[];
  for(const row of rows) {
    const nick=row.self && snapshot.selfNick ? snapshot.selfNick : row.name;
    const matches=players.filter(p=>row.self ? p.isSelf : !p.isSelf && nick && key(p.nick)===key(nick));
    if(matches.length>1) continue;
    if(matches.length===1) {
      const match=matches[0];
      if(used.has(match)) continue;
      used.add(match);
      if(match.team==='unknown') {
        match.team=row.team;
        match.fromTab=true;
      }
    } else {
      extras.push({nick,team:row.team,isSelf:row.self,tabOnly:true,
        status:'unknown',sorties:[],awards:[],kills:0,deaths:0,assists:0});
    }
  }
  view.players=players.concat(extras);
  return view;
}
module.exports={tabView};
