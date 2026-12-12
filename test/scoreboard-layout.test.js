'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readTable,trackTable,labelRows}=require('../scripts/scoreboard-layout');

function sample(left,right) {
  const width=1920,height=1080,pixels=Buffer.alloc(width*height*4);
  function paint(x,y,w,h) {
    for(let i=0;i<h;i++) pixels.fill(255,((y+i)*width+x)*4,((y+i)*width+x+w)*4);
  }
  for(const x of [50,105,160,215,270,367,1413,1548,1627,1704,1781,1859])
    paint(x-3,320,7,5);
  for(const [x,ids] of [[633,left],[989,right]])
    ids.forEach((id,i)=>paint(x+id*10,344+i*24,7,8));
  return readTable({width,height,pixels});
}
test('tab rejects bright screens, empty boards and uncalibrated sizes',()=>{
  assert.equal(readTable({width:1280,height:720}),null);
  assert.equal(readTable({width:1920,height:1080,pixels:Buffer.alloc(1920*1080*4,255)}),null);
  assert.equal(sample([],[]),null);
});
test('row movement and late arrivals do not require re-reading all names',()=>{
  const read=trackTable(), a=sample([1,2],[3,4]),b=sample([2,5,1],[4,3,6]);
  assert.equal(read(a).added.length,4);
  assert.equal(read(null),null);
  const delta=read(b);
  assert.equal(delta.matches.length,4);
  assert.equal(delta.added.length,2);
  assert.equal(read(b).added.length,0);
});
test('ambiguous and switched rows cannot silently transfer identity',()=>{
  const read=trackTable();
  read(sample([1,2],[3,4]));
  assert.equal(read(sample([1,1,3],[2,4])).matches.length,1);
});
test('only an unambiguous exact self token selects the team',()=>{
  const table=sample([1,2],[3,4]);
  const word=(x,text)=>({x,y:342,width:42,height:12,text});
  assert.equal(labelRows(table,[word(710,'Pilot1')],'Pilot'),null);
  assert.equal(labelRows(table,[word(710,'Pilot'),word(1020,'Pilot')],'Pilot'),null);
  const result=labelRows(table,[word(710,'甲'),word(1020,'Pilot')],'Pilot');
  assert.deepEqual(result.get(table.rows[0]),{candidate:'甲',side:'enemy'});
});
