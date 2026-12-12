'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {BattleState} = require('../src/main/battle-state');
const row = (b, nick) => b.snapshot().players.find(p => p.nick === nick);
const hit = (b, time, msg) => b.ingest({time, msg});

test('выезд без второго участника не сохраняется даже после чата и уведомления о выходе', () => {
  const b = new BattleState('Я');
  hit(b, 1, 'Я (A) уничтожил [ии] Recon Micro');
  b.ingestChat({sender:'Друг',mode:'Team'});
  hit(b, 2, 'Игрок потерял связь');
  assert.equal(b.canRecord(),false);
  b.observeMission({objectives:null});
  hit(b, 3, 'Я (A) уничтожил Цель (B)');
  assert.equal(b.canRecord(),false);
  b.observeMission({objectives:[{primary:true}]});
  assert.equal(b.canRecord(),true);
  b.reset();
  assert.equal(b.canRecord(),false);
});

test('чат даёт строку немедленно, клан и платформа не дублируют игрока', () => {
  const b = new BattleState();
  b.ingestChat({sender:'妙不的龟@psn',mode:'[Команда]'});
  assert.equal(row(b,'妙不的龟@psn').team,'ally');
  assert.equal(row(b,'妙不的龟@psn').status,'unknown');
  hit(b, 1, '-TAG- 妙不的龟@psn (A) уничтожил Кто (B)');
  assert.equal(row(b,'Кто').team,'enemy');
  assert.equal(b.snapshot().players.length,2);
  assert.equal(b.ingestChat({mode:'All',sender:'X',enemy:false}),false);
  assert.equal(b.ingestChat({mode:'All',sender:'X',enemy:'true'}),false);
  b.ingestChat({mode:'All',sender:'X',enemy:true});
  assert.equal(row(b,'X').team,'enemy');
  b.ingestChat({mode:'Team',sender:'X'});
  assert.equal(row(b,'X').team,'ally');
});

test('слабый сигнал ждёт привязки и перепроверяется после командного чата', () => {
  const b = new BattleState('Сергей');
  hit(b,1,'Андрей (A) поджёг Михаил (B)');
  assert.equal(row(b,'Андрей').team,'unknown');
  hit(b,2,'Михаил (B) уничтожил Сергей (C)');
  assert.equal(row(b,'Михаил').team,'enemy');
  assert.equal(row(b,'Андрей').team,'ally');
  b.ingestChat({mode:'Команда',sender:'Михаил'});
  assert.equal(row(b,'Михаил').team,'ally');
  b.reset();
  hit(b,1,'Сергей (C) поджёг Андрей (A)');
  assert.equal(row(b,'Андрей').team,'unknown');
});

test('посмертный фраг, настоящий повторный выезд и итоговая карточка', () => {
  const b = new BattleState();
  hit(b,177,'Pilot (M3A3 Bradley) уничтожил Foe (A)');
  hit(b,179,'Other (C) уничтожил Pilot (M3A3 Bradley)');
  hit(b,180,'Pilot (M3A3 Bradley) уничтожил Other (C)');
  assert.equal(row(b,'Pilot').status,'dead');
  assert.equal(row(b,'Pilot').sorties.length,1);
  hit(b,200,'Pilot (M3A3 Bradley) уничтожил X (D)');
  const p = row(b,'Pilot');
  assert.equal(p.sorties.length,2);
  assert.equal(p.vehicleSummary.length,1);
  assert.equal(p.vehicleSummary[0].kills,3);
  assert.equal(p.status,'alive');
});

test('вложенная техника, отдельный модуль и три сообщения об одной потере', () => {
  const b = new BattleState();
  for (const verb of ['нанёс фатальное повреждение','нанёс критическое повреждение','сбил'])
    hit(b,274,'Player (IRIS-T SLM (СОУ)) '+verb+' Pilot (▄Su-30МК)');
  hit(b,286,'Friend (A) уничтожил IRIS-T SLM (СОУ)');
  assert.equal(row(b,'Pilot').deaths,1);
  assert.equal(row(b,'Player').kills,1);
  assert.equal(row(b,'Player').sorties[0].vehicle,'IRIS-T SLM (СОУ)');
  assert.equal(row(b,'IRIS-T SLM'),undefined);
  assert.equal(row(b,'Friend'),undefined);
});

test('обрыв связи в двух форматах, возврат, незнакомая служебная строка', () => {
  const b = new BattleState();
  hit(b,1,'甲 (A) уничтожил 乙 (B)');
  hit(b,3,'乙td! kd?NET_PLAYER_DISCONNECT_FROM_GAME');
  assert.equal(row(b,'乙').status,'left');
  hit(b,4,'乙 потерял связь');
  hit(b,5,'Unknowntd! kd?NET_PLAYER_DISCONNECT_FROM_GAME');
  assert.equal(b.snapshot().players.length,2);
  hit(b,30,'乙 (C) уничтожил 甲 (A)');
  assert.equal(row(b,'乙').status,'alive');
});

test('OCR preview ignores conflicting names and stops after a stable pair of frames', () => {
  const {scoreboardPreview} = require('../scripts/scoreboard-preview');
  const read = scoreboardPreview('PilotAlpha', [[0,250],[300,600]]);
  const words = ['PilotAlpha','甲','乙','PilotEcho'].map((text,i) => ({
    text, x:i < 2 ? 37 : 341, width:120, y:(i%2)*30,
  }));
  assert.equal(read(0, words),null);
  assert.equal(read(100, words),null);
  words[3].text = 'PilotEch0';
  assert.deepEqual(read(900, words),{PilotAlpha:'ally','甲':'ally','乙':'enemy'});
  assert.equal(read(2000, words),null);
});

test('чат без участия в бою не включается в запись или обмен составами', () => {
  const b = new BattleState();
  hit(b,2,'A (Tank) уничтожил B (Plane)');
  b.ingestChat({sender:'C',mode:'Team'});
  assert.equal(b.snapshot().players.length,3);
  assert.equal(b.snapshot({includeChatOnly:false}).players.length,2);
  assert.equal(b.canRecord(),true);
});

test('запоздавший выход не затирает новые события, английский выход учитывается', () => {
  const b = new BattleState();
  hit(b,90,'Pilot (A) destroyed Foe (B)');
  hit(b,60,'Pilot потерял связь');
  hit(b,61,'Pilottd! kd?NET_PLAYER_DISCONNECT_FROM_GAME');
  assert.equal(row(b,'Pilot').status,'alive');
  hit(b,91,'Pilot has disconnected');
  assert.equal(row(b,'Pilot').status,'left');
});
