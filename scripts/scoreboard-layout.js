'use strict';
// Developer tool for supplied 1080p screenshots only. Input: tightly packed BGRA.
function readTable({width, height, pixels}) {
  if (![1919,1920].includes(width) || ![1079,1080].includes(height) ||
      pixels.length !== width * height * 4) return null;
  const light = (x,y) => {
    const i = (width*y+x)*4;
    return Math.max(pixels[i],pixels[i+1],pixels[i+2]);
  };
  // Mirrored header symbols identify the layout before doing OCR.
  const icons = [50,105,160,215,270,367,1413,1548,1627,1704,1781,1859];
  function header(y) {
    return icons.filter(x => {
      if (light(x,y)<130) return false;
      let white=0;
      for(let j=y-9;j<=y+9;j++) for(let i=x-10;i<=x+10;i++)
        if(light(i,j)>200) white++;
      return white>18 && white<230;
    }).length;
  }
  let top=0, best=9;
  for(let y=200;y<530;y++) {
    const score=header(y);
    if(score>best) { best=score; top=y; }
  }
  if(!top) return null;
  const rows=[];
  for(const [side,x] of [['left',633],['right',989]]) {
    for(let n=0;n<20;n++) {
      const cy=top+27+n*24;
      const mask=[];
      for(let j=-10;j<=10;j++) for(let i=0;i<298;i++) {
        const a=light(x+i,cy+j);
        if(a>84) mask.push((j+10)*298+i);
      }
      if(mask.length<25) break;
      if(mask.length>2700) return null;
      rows.push({side,x,y:cy,mask});
    }
    if(rows.filter(r=>r.side===side).length<2) return null;
  }
  return {top,rows};
}

function similarity(a,b) {
  const set=new Set(b.mask);
  let same=0;
  for(const i of a.mask) if(set.has(i)) same++;
  return 2*same/(a.mask.length+b.mask.length);
}

function compare(first,second) {
  const rank=(row,rows)=>rows.map(other=>({other,score:similarity(row,other)}))
    .sort((a,b)=>b.score-a.score);
  const pairs=[];
  for(const row of first.rows) {
    const [best,runner]=rank(row,second.rows);
    if(best.score<0.76 || best.score-runner.score<0.12 || row.side!==best.other.side) continue;
    const [back,next]=rank(best.other,first.rows);
    if(back.other===row && back.score-next.score>=0.12)
      pairs.push({from:row,to:best.other,score:best.score});
  }
  return pairs;
}

// In-memory, one instance per battle. Only request text for previously unseen
// rows. Row identity alone is not proof of a player's name.
function trackTable() {
  let previous=null;
  return table=>{
    if (!table) return null;
    const matches=previous ? compare(previous,table) : [];
    const repeated=new Set(matches.map(p=>p.to));
    const added=table.rows.filter(row=>!repeated.has(row));
    previous=table;
    return {matches,added};
  };
}

function labelRows(table,words,self) {
  const rows=table.rows.map(row=>{
    const tokens=words.filter(w=>w.x>=row.x && w.x+w.width<=row.x+298 &&
      Math.abs(w.y+w.height/2-row.y)<=10).sort((a,b)=>a.x-b.x)
      .map(w=>w.text.normalize('NFC').trim()).filter(Boolean);
    return {row,tokens};
  });
  const mine=rows.filter(r=>r.tokens.includes(self.normalize('NFC')));
  if (mine.length!==1) return null;
  return new Map(rows.map(({row,tokens})=>[row,{
    side:row.side===mine[0].row.side?'ally':'enemy',
    // Tokens are OCR suggestions, never used to create players.
    candidate:tokens.join(' '),
  }]));
}
module.exports={readTable,compare,trackTable,labelRows};
