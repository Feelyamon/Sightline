'use strict';

function key(name) {
  return name.normalize('NFC').trim().toLowerCase()
    .replace(/^[•'⋇]+/u,'')
    .replace(/^(?:\[[^\]\s]+\]|([=*^.┼\-])[^\s]+?\1)\s*(?=\S)/u,'')
    .replace(/^⋇/,'').trim();
}

// Only well-defined OCR substitutions. Never use general edit distance for IDs.
function folded(name) {
  return name.replace(/#([il])$/u,'#1').replace(/(?<=\d{2})з$/u,'3')
    .replace(/[аеорсухкмтнв]/gu,c=>'aeopcyxkmthb'['аеорсухкмтнв'.indexOf(c)]);
}

// Cyrillic can be split into Latin glyphs (ы -> b1) by the primary
// reader. Require independent Cyrillic evidence, same clan and known side.
function corroborated(row,p,nick) {
  if(row.team!==p.team || !['ally','enemy'].includes(p.team) ||
    !row.name || !/^[а-яё ]{8,}$/u.test(nick)) return false;
  const tag=s=>s.trim().toLowerCase().match(/^(?:\[[^\]\s]+\]|([=*^.┼-])[^\s]+?\1)(?=\s)/u)?.[0];
  const clan=tag(p.nick);
  if(!clan || tag(row.name)!==clan) return false;
  const visual=s=>folded(s).replace(/ы/gu,'b1').replace(/б/gu,'6')
    .replace(/ф/gu,'φ').replace(/г/gu,'r');
  if(visual(key(row.name))!==visual(nick)) return false;
  return (row.aliases || []).some(alias=>{
    const alt=key(alias);
    return tag(alias)===clan && /^[а-яё ]+$/u.test(alt) && alt.length===nick.length &&
      [...alt].filter((c,i)=>c!==nick[i]).length===1;
  });
}

function score(row,p) {
  if(row.self || p.isSelf) return row.self && p.isSelf ? 4 : 0;
  const nick=key(p.nick);
  let best=0;
  for(const name of [row.name,...(row.aliases || [])]) {
    if(!name)continue;
    const value=key(name);
    if(value===nick) return 3;
    if(nick.length>=6 && folded(nick)===folded(value)) best=2;
    // The game renders a stylised clan delimiter as a cross or arrow.
    if(nick.length>=6 && p.nick.startsWith('┼') &&
      value===p.nick.toLowerCase().replace(/[┼\s]/gu,'')) best=2;
  }
  return best || (corroborated(row,p,nick) ? 1 : 0);
}

function uniqueBest(list) {
  const max=Math.max(0,...list);
  return max && list.indexOf(max)===list.lastIndexOf(max) ? list.indexOf(max) : -1;
}

// Tab slots are the last visible roster. Preserve unmatched events separately.
// Only decorate the renderer's copy, never write OCR into history or sync.
function tabView(snapshot, rows, status) {
  const view={...snapshot,tabStatus:status};
  if (!rows.length) return view;
  const players=snapshot.players.map(p=>({...p}));
  const scores=rows.map(row=>players.map(p=>score(row,p)));
  const used=new Set(), extras=[];
  rows.forEach((row,i)=>{
    const j=uniqueBest(scores[i]);
    if(j>=0 && uniqueBest(scores.map(list=>list[j]))===i) {
      const match=players[j];
      used.add(match);
      if(match.team==='unknown') {
        match.team=row.team;
        match.fromTab=true;
      }
    } else {
      const nick=row.self && snapshot.selfNick ? snapshot.selfNick : row.name;
      extras.push({nick,team:row.team,isSelf:row.self,tabOnly:true,
        status:'unknown',sorties:[],awards:[],kills:0,deaths:0,assists:0});
    }
  });
  view.tabCount=rows.length;
  view.unmatched=players.filter(p=>!used.has(p));
  view.players=players.filter(p=>used.has(p)).concat(extras);
  return view;
}
module.exports={tabView};
