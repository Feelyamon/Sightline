'use strict';

function key(name) {
  return name.normalize('NFC').trim().toLowerCase()
    .replace(/^[•'⋇]+/u,'')
    .replace(/^(?:\[[^\]\s]+\]|┾[^\s]+┿|([=*^.┼\-])[^\s]+?\1)\s*(?=\S)/u,'')
    .replace(/^[⋇⁂]/,'').trim();
}

// Only well-defined OCR substitutions. Never use general edit distance for IDs.
function folded(name) {
  return name.replace(/#([il])$/u,'#1').replace(/(?<=\d{2})з$/u,'3')
    .replace(/[аеорсухкмтнв]/gu,c=>'aeopcyxkmthb'['аеорсухкмтнв'.indexOf(c)]);
}

function visual(s) {
  return folded(s).replace(/\s/g,'').replace(/ы|b[i1]/gu,'b1').replace(/б/gu,'6')
    .replace(/[ф中]/gu,'φ').replace(/г/gu,'r');
}

// An OCR preference changes only the preview, never the identity score.
function displayName(row) {
  const primary=key(row.name || '');
  const enlarged=key(row.zoom || ''), normal=key(row.ru || '');
  for(const name of [row.zoom,row.ru]) {
    if(!name) continue;
    const value=key(name);
    if(!/^[а-яё\d _.-]+$/u.test(value) || (value.match(/[а-яё]/gu)||[]).length<3) continue;
    const distinctive=/[жцчшщъыьэюяйёфдгбп]/u.test(value);
    if(!primary || (distinctive && (visual(primary)===visual(value) ||
       (normal===enlarged && !/\p{Script=Han}{2}/u.test(primary))))) return name;
  }
  return row.name;
}

// Cyrillic can be split into Latin glyphs (ы -> b1) by the primary
// reader. Require independent Cyrillic evidence, same clan and known side.
function corroborated(row,p,nick) {
  if(row.team!==p.team || !['ally','enemy'].includes(p.team) ||
    !row.name || !/^[а-яё ]{8,}$/u.test(nick)) return false;
  const tag=s=>s.trim().toLowerCase().match(/^(?:\[[^\]\s]+\]|([=*^.┼-])[^\s]+?\1)/u)?.[0];
  const clan=tag(p.nick);
  if(!clan || tag(row.name)!==clan) return false;
  if(visual(key(row.name))!==visual(nick)) return false;
  return (row.aliases || []).some(alias=>{
    const alt=key(alias).replace(/\s/g,'');
    const compact=nick.replace(/\s/g,'');
    return tag(alias)===clan && /^[а-яё ]+$/u.test(alt) && alt.length===compact.length &&
      [...alt].filter((c,i)=>c!==compact[i]).length===1;
  });
}

// Compare the entire clan and player string, retaining all digits.
function sameTaggedName(name,p) {
  const parts=p.nick.trim().match(/^(?:\[([^\]\s]+)\]|([=*^.\-])([^\s]+?)\2|[┾┼]([^\s]+)[┿┼])\s+(.+)$/u);
  if(!parts) return false;
  const clan=(parts[1] || parts[3] || parts[4]).toLowerCase();
  const compact=s=>s.toLowerCase().replace(/[\s_]/gu,'');
  const raw=name.toLowerCase().replace(/^[\[\-=*^.┼┾]+/u,'');
  if(!raw.startsWith(clan)) return false;
  const body=raw.slice(clan.length).replace(/^[\]\-=*^.┼┿\s]+/u,'');
  const expected=compact(key(p.nick));
  if(expected.length<3) return false;
  if(compact(body)===expected) return true;
  return /^[⋇⁂]/u.test(parts[5]) && compact(body.replace(/^[aк]\s+/u,''))===expected;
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
    if(row.team===p.team && row.team!=='unknown') {
      const compact=nick.replace(/[ _]/g,'');
      if(sameTaggedName(name,p) ||
        (compact.length>=8 && compact===value.replace(/[ _]/g,''))) best=2;
    }
    // The game renders a stylised clan delimiter as a cross or arrow.
    if(nick.length>=6 && p.nick.startsWith('┼') &&
      value===p.nick.toLowerCase().replace(/[┼\s]/gu,'')) best=2;
  }
  return best || (corroborated(row,p,nick) ? 1 : 0);
}

function previewVehicle(row,player) {
  if(row.team!=='ally' || !row.vehicle || player.team!=='ally' ||
    player.status==='left' || player.lastSeen>row.observedAt) return;
  const normalize=s=>folded(s).replace(/[^a-zа-я0-9]/gu,'');
  const last=(player.vehicleSummary || player.sorties || []).at(-1);
  if(last && [last.vehicle,last.label].some(v=>v && normalize(v)===normalize(row.vehicle))) return;
  player.tabVehicle=row.vehicle;
}

function uniqueBest(list) {
  const max=Math.max(0,...list);
  return max && list.indexOf(max)===list.lastIndexOf(max) ? list.indexOf(max) : -1;
}

// Tab slots are the last visible roster. Preserve unmatched events separately.
// Only decorate the renderer's copy, never write OCR into history or sync.
function tabView(snapshot, rows, status, chatNames=[]) {
  const view={...snapshot,tabStatus:status};
  if (!rows.length) return view;
  const players=snapshot.players.map(p=>({...p}));
  const scores=rows.map(row=>players.map(p=>score(row,p)));
  const hints=[...chatNames].filter(nick=>!players.some(p=>key(p.nick)===key(nick)));
  const hintRows=hints.map(nick=>rows.map(row=>score(row,{nick,team:'unknown'})));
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
      previewVehicle(row,match);
    } else {
      let nick=row.self && snapshot.selfNick ? snapshot.selfNick : displayName(row);
      if(!row.self && !scores[i].some(Boolean)) {
        const h=uniqueBest(hintRows.map(list=>list[i]));
        if(h>=0 && uniqueBest(hintRows[h])===i) nick=hints[h];
      }
      extras.push({nick,team:row.team,isSelf:row.self,tabOnly:true,
        status:'unknown',sorties:[],awards:[],kills:0,deaths:0,assists:0});
      previewVehicle(row,extras.at(-1));
    }
  });
  view.tabCount=rows.length;
  // Hide only empty chat aliases with one confirmed console owner.
  function duplicateAlias(p) {
    if(!/@live$/i.test(p.nick) || p.status!=='unknown' || p.isSelf || p.kills ||
      p.deaths || p.assists || p.sorties?.length || p.awards?.length) return false;
    const base=key(p.nick.slice(0,-5));
    const owners=players.filter(q=>key(q.nick)===base);
    return owners.length===1 && used.has(owners[0]) && owners[0].team===p.team &&
      /(?:^|\s)[⋇⁂]/u.test(owners[0].nick);
  }
  view.unmatched=players.filter(p=>!used.has(p) && !duplicateAlias(p));
  view.players=players.filter(p=>used.has(p)).concat(extras);
  return view;
}
module.exports={tabView};
