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

test('Tab reconciles mixed scripts, tags and OCR digit variants without duplicated slots',()=>{
  const players=['[QGS] 委員長一号','-Holo- панк003','┼OSPF┼ tigre552','-PaVyK- dobriyvecher#1','Missing']
    .map(nick=>({nick,team:'unknown',kills:1}));
  const rows=[{name:'[QGS]委員長一号'},{name:'-Holo-naHK003',aliases:['•-Holo- панк00З']},
    {name:'OSPFtigre552'},{name:'dobriyvecher#l'},{name:''}]
    .map(r=>({...r,team:'enemy'}));
  const view=tabView({players},rows,'ok');
  assert.equal(view.tabCount,5);
  assert.equal(view.players.length,5);
  assert.equal(view.players.filter(p=>p.kills===1).length,4);
  assert.deepEqual(view.unmatched.map(p=>p.nick),['Missing']);
  assert.ok(players.every(p=>p.team==='unknown'));
});
test('ambiguous OCR cannot assign a side or reuse a player',()=>{
  const players=['[X] Pilot123','[Y] Pilot123','Alice','Bob','Cat'].map(nick=>({nick,team:'unknown'}));
  const rows=[{name:'Pilot123'},{name:'Alice',aliases:['Bob']},{name:'Cat'},{name:'Cat'}]
    .map(r=>({...r,team:'ally'}));
  const view=tabView({players},rows,'ok');
  assert.equal(view.unmatched.length,5);
  assert.ok(view.players.every(p=>p.tabOnly));
});
test('recognition collapses repeated symbols only between blanks',()=>{
  const {decode}=require('../src/main/tab-ocr');
  assert.equal(decode({dims:[1,5,3],data:[0,1,0,0,1,0,1,0,0,0,1,0,0,0,1]},['','甲','A']),'甲甲A');
});

test('two OCR readings restore a Cyrillic log row only with matching clan and side',()=>{
  const player={nick:'-3Rch- Рыбка Фугу',team:'ally',kills:1,deaths:1};
  const row={name:'-3Rch- Pb16ka Φyry',aliases:['-3Rch- Рыбка Фуру'],team:'ally'};
  const view=(rows,players=[player])=>tabView({players},rows,'ok');
  assert.deepEqual(view([row]).players,[player]);
  assert.equal(view([row]).unmatched.length,0);
  for(const change of [{team:'enemy'},{aliases:[]},{name:'-XYZ- Pb16ka Φyry'},
    {aliases:['-3Rch- Рыбка Фара']},{name:'-3Rch- Pb16ka Φyra'}]) {
    assert.equal(view([{...row,...change}]).unmatched.length,1);
  }
  assert.equal(view([row,row]).unmatched.length,1);
  assert.equal(view([row],[{...player,team:'unknown'}]).unmatched.length,1);
});

test('mixed scripts, missing tag spaces, platform icons and clan separators',()=>{
  const players=['-3Rch- Рыбка Фугу','[NRDS] ⁂Romario9860','Romario9860@live','-GHWK- JoKeR_TaSHa_69','-wtbt- 全 无 敌','=WLB= 我爱伊雷娜','┾GRYF┿ john_jasielec'].map((nick,i)=>({nick,team:[0,1,2,6].includes(i)?'ally':'enemy',status:i===2?'unknown':'alive',kills:i===2?0:1}));
  const rows=['-3Rch-Pbi6ka中yry','[NRDS] A Romario9860','-GHWK- JoKeR TaSHa 69','-wtbt-全无敌','=WLB-我爱伊雷娜','GRYF john jasielec']
    .map((name,i)=>({name,team:[0,1,5].includes(i)?'ally':'enemy'}));
  rows[0].aliases=['-3Rch- Рыбка Фуру'];
  const v=tabView({players},rows,'ok');
  assert.deepEqual(v.unmatched,[]);
  assert.equal(v.players.filter(p=>p.kills===1).length,6);
  rows[2].name='-GHWwK- JoKeR TaSHa 69';
  assert.deepEqual(tabView({players},rows,'ok').unmatched,[]);
  players[2].kills=1;
  assert.deepEqual(tabView({players},rows,'ok').unmatched,[players[2]]);
  rows[2].name='-GHWK- JoKeR TaSHa 68';
  assert.ok(tabView({players},rows,'ok').unmatched.some(p=>p.nick===players[3].nick));
});

test('vehicle preview is local and never credits earlier kills to a new vehicle',()=>{
  const player={nick:'Pilot',team:'ally',status:'dead',lastSeen:9,sorties:[{vehicle:'A1',kills:2}]};
  const rows=[{name:'Pilot',team:'ally',vehicle:'B2',observedAt:10},
    {name:'New',team:'ally',vehicle:'C3'},{name:'Other',team:'enemy',vehicle:'D4'}];
  const v=tabView({players:[player]},rows,'ok');
  assert.deepEqual(v.players.map(p=>p.tabVehicle),['B2','C3',undefined]);
  assert.equal(v.players[0].status,'dead');
  assert.equal(player.tabVehicle,undefined);
  assert.equal(player.sorties.length,1);
  for(const change of [{lastSeen:11},{status:'left'},{sorties:[{vehicle:'B2'}]}])
    assert.equal(tabView({players:[{...player,...change}]},rows,'ok').players[0].tabVehicle,undefined);
});

test('Russian preview precedes combat and keeps Latin and Chinese names intact',()=>{
  const rows=[
    {name:'-3Rch-Pbi6ka中yry',ru:'-3Rch- Рыбка Фуру',zoom:'-3Rch- Рыбка Фугу'},
    {name:'POMA',ru:'РОМА',zoom:'РОМА'},
    {name:'全无敌',ru:'Фуга',zoom:'Фуга'},
  ].map(r=>({...r,team:'ally'}));
  const result=tabView({players:[]},rows,'ok');
  assert.deepEqual(result.players.map(p=>p.nick),['-3Rch- Рыбка Фугу','POMA','全无敌']);
});
test('8111 chat hints confirm spelling only in this battle without adding players',()=>{
  const {BattleState}=require('../src/main/battle-state');
  const battle=new BattleState('');
  const row={name:'Pb16ka Φyry',team:'enemy',aliases:['рыбка фугу']};
  const shown=()=>tabView(battle.snapshot(),[row],'ok',battle.chatNames).players[0];
  assert.equal(battle.ingestChat({sender:'Рыбка Фугу',mode:'All'}),false);
  assert.equal(shown().nick,'Рыбка Фугу');
  assert.equal(shown().tabOnly,true);
  assert.equal(battle.snapshot().players.length,0);
  assert.equal(battle.snapshot().chatNames,undefined);
  battle.ingestChat({sender:'[A] Рыбка Фугу',mode:'All'});
  assert.equal(shown().nick,row.name);
  battle.reset();
  assert.equal(battle.chatNames.size,0);
});
