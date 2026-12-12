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

function vehicleWords(row,words) {
  return words.filter(w=>w.x>=428 && w.x+w.width<=605 &&
    Math.abs(w.y+w.height/2-row.y)<=10).sort((a,b)=>a.x-b.x)
    .map(w=>w.text).join(' ').trim();
}

function vehicleLabel(en,ru) {
  // Prefer a coherent Cyrillic designation over mixed Latin OCR artefacts.
  const useRu=/^(?:[а-яё]{4,}(?:\s|$)|[а-яё]{1,4}-\d)/iu.test(ru) &&
    !/^[A-Z][a-z]{2,}\s/.test(en);
  const name=(useRu ? ru : en || ru).replace(/^[@◎◉]+/u,'').trim();
  if((!en && /^[а-яё]{1,3}$/u.test(name)) || name.length>40 || !/[a-zа-яё]{2}|[a-zа-яё]-?\d/iu.test(name)) return '';
  return name.replace(/^т-(\d)О/iu,(_,d)=>'Т-'+d+'0').replace(/^т-/u,'Т-')
    .replace(/^миг-/u,'МиГ-').replace(/\(p\)$/u,'(P)').replace(/(\dR)l$/u,'$1I');
}

function vehicleMask(row,raw,width) {
  const mask=[];
  for(let dy=-9;dy<=10;dy++) for(let x=430;x<602;x++) {
    if(raw[(row.y+dy-200)*width+x]>95) mask.push((dy+9)*172+x-430);
  }
  return mask;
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
  let recognition, russian=[], zoom=[];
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
      for (const {from,to} of matches) Object.assign(to,{name:from.name,aliases:from.aliases,ru:from.ru,zoom:from.zoom});
      for(const row of table.rows) if(row.side==='left') {
        row.ink=vehicleMask(row,raw,width);
        if(row.ink.length<24) row.vehicle='';
      }
      for(const {from,to} of matches) if(to.ink && to.vehicle===undefined) {
        const previous=new Set(from.ink);
        const overlap=to.ink.filter(i=>previous.has(i)).length;
        if(2*overlap>=0.95*(from.ink.length+to.ink.length)) to.vehicle=from.vehicle;
      }
      const vehicles=table.rows.filter(r=>r.ink && r.vehicle===undefined);
      // The yellow player name is distinct from blue allies and green squad.
      for (const row of table.rows) {
        let gold=0;
        for(let y=row.y-10;y<=row.y+10;y++) gold+=goldRows[y];
        row.gold=row.side==='left' && gold>35;
      }
      pending=table.rows;
      russian=[];
      zoom=[];
      recognition=require('./tab-ocr').recognize(added,raw,width,()=>active)
        .then(()=>true,()=>false);
      words=[];
      child.stdin.write(added.map(r=>r.y*width+r.x).concat(vehicles.map(r=>r.y*width+430)).join(',')+'\n');
      if (added.length || vehicles.length) { count++; return say('reading'); }
      line='done';
    }
    if (line.startsWith('zoom ') || line.startsWith('word ') || line.startsWith('ru ')) {
      const [,x,y,w,h,encoded]=line.split(' ');
      (line.startsWith('zoom ')?zoom:line.startsWith('ru ')? russian:words).push({x:+x,y:+y,width:+w,height:+h,text:Buffer.from(encoded,'base64').toString('utf8')});
    } else if (line==='done' && pending) {
      const modelOk=await recognition;
      if(!active)return;
      for (const r of pending) if (r.name===undefined) {
        r.ru=candidate(r,russian);
        r.zoom=candidate(r,zoom);
        const names=[r.primary,candidate(r,words),r.ru,r.zoom].filter(Boolean);
        r.name=names[0] || '';
        r.aliases=[...new Set(names.slice(1))];
      }
      for(const r of pending) if(r.ink && r.vehicle===undefined) {
        r.vehicle=vehicleLabel(vehicleWords(r,words),vehicleWords(r,russian));
      }
      const own=pending.filter(r=>r.gold);
      const rows=pending.map(r=>({
        name:r.name, ru:r.ru, zoom:r.zoom, vehicle:r.vehicle, aliases:r.aliases, self:own.length===1 && r===own[0],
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

module.exports={monitor,candidate,vehicleLabel};
