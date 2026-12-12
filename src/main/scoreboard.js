'use strict';
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { readTable, trackTable } = require('./scoreboard-layout');

function candidate(row, words) {
  const tokens = words.filter(w => w.x >= row.x && w.x + w.width <= row.x + 308 &&
    Math.abs(w.y + w.height / 2 - row.y - 2) <= 11).sort((a,b) => a.x - b.x);
  // A tag by itself is not a nickname. Require coverage to the rightmost ink.
  const end = row.x + row.mask.reduce((n,i) => Math.max(n,i%298),0);
  const last = tokens.at(-1);
  if (!last || end - last.x - last.width > 10) return '';
  const name = tokens.map(t=>t.text).join(' ').normalize('NFC').trim();
  return name.length <= 70 && /[\p{L}\p{N}]/u.test(name) ? name : '';
}

function monitor(exe, publish, args = [String(process.pid)]) {
  const child = spawn(exe, args, {windowsHide:true, stdio:['pipe','pipe','ignore']});
  const track = trackTable();
  let active = true, pending = null, words = [], count = 0;
  const say = (status, rows) => { if (active) publish(status,rows); };
  const stream = createInterface({input:child.stdout});
  function stop() {
    active=false;
    stream.close();
    child.kill();
  }
  function failed() {
    if (active) { say('failed'); stop(); }
  }
  child.on('error',failed);
  child.stdin.on('error',failed);
  let recognition, russian=[];
  async function handle(line) {
    if (!active) return;
    if (line.startsWith('frame ')) {
      const width=Number(line.slice(6,10));
      if (![1919,1920].includes(width)) return failed();
      const [, ,plane,yellow]=line.split(' ');
      const raw=Buffer.from(plane,'base64');
      const goldRows=Buffer.from(yellow,'base64');
      if (raw.length!==width*840 || goldRows.length<1079) return failed();
      const pixels=Buffer.alloc(width*1080*4);
      for(let i=0;i<raw.length;i++) pixels[4*(width*200+i)]=raw[i];
      const table=readTable({pixels,width,height:1080});
      if (!table) { child.stdin.write('\n'); return say('miss'); }
      const {matches,added}=track(table);
      for (const {from,to} of matches) Object.assign(to,{name:from.name,aliases:from.aliases});
      // The yellow player name is distinct from blue allies and green squad.
      for (const row of table.rows) {
        let gold=0;
        for(let y=row.y-10;y<=row.y+10;y++) gold+=goldRows[y];
        row.gold=row.side==='left' && gold>35;
      }
      pending=table.rows;
      russian=[];
      recognition=require('./tab-ocr').recognize(added,raw,width,()=>active)
        .then(()=>true,()=>false);
      words=[];
      child.stdin.write(added.map(r=>r.y*width+r.x).join(',')+'\n');
      if (added.length) { count++; return say('reading'); }
      line='done';
    }
    if (line.startsWith('word ') || line.startsWith('ru ')) {
      const [,x,y,w,h,encoded]=line.split(' ');
      (line.startsWith('ru ')?russian:words).push({x:+x,y:+y,width:+w,height:+h,text:Buffer.from(encoded,'base64').toString('utf8')});
    } else if (line==='done' && pending) {
      const modelOk=await recognition;
      if(!active)return;
      for (const r of pending) if (r.name===undefined) {
        const names=[r.primary,candidate(r,words),candidate(r,russian)].filter(Boolean);
        r.name=names[0] || '';
        r.aliases=[...new Set(names.slice(1))];
      }
      const own=pending.filter(r=>r.gold);
      const rows=pending.map(r=>({
        name:r.name, aliases:r.aliases, self:own.length===1 && r===own[0],
        team:own.length===1 ? (r.side===own[0].side?'ally':'enemy') : 'unknown'
      }));
      pending=null;
      words=[];
      if (own.length===1) say(modelOk?'ok':'fallback',rows);
      else say('uncertain',[]);
    } else if (['ready','size','unavailable','failed','miss'].includes(line)) say(line);
  }
  async function consume() {
    for await(const line of stream) await handle(line);
    if(!args.includes('--fixture')) failed();
  }
  consume().catch(failed);
  return {stop, get passes(){return count;}};
}

module.exports={monitor,candidate};
