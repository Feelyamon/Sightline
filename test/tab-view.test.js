'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {tabView}=require('../src/main/tab-view');
test('Tab affects only the display, never the saved snapshot',()=>{
  const snap={selfNick:'Me',players:[{nick:'[X] A',team:'unknown'},{nick:'B',team:'ally'}]};
  const rows=[{name:'A',team:'enemy'},{name:'B',team:'enemy'},{name:'甲',team:'ally'}];
  const view=tabView(snap,rows,'ok');
  assert.deepEqual(view.players.map(p=>p.team),['enemy','ally','ally']);
  assert.equal(view.players[2].tabOnly,true);
  assert.equal(snap.players.length,2);
  assert.equal(snap.players[0].team,'unknown');
  assert.equal(tabView(snap,[],'').players.length,2);
});
