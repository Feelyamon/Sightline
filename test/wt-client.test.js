'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { WtClient } = require('../src/main/wt-client');

/**
 * Поднимает подставной сервер вместо игры. Журнал задаётся снаружи, чтобы
 * воспроизвести скользящее окно и стык боёв — то, на чём ломалась смена боя.
 */
function fakeGame(getDamage, isValid = () => true, extra = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/map_info')) {
      res.end(JSON.stringify({ valid: isValid(), map_generation: 1, grid_zero: [0, 0] }));
    } else if (req.url.startsWith('/mission')) {
      res.end(JSON.stringify({ status: isValid() ? 'running' : 'success' }));
    } else if (req.url.startsWith('/hudmsg')) {
      res.end(JSON.stringify({ events: extra.events || [], damage: getDamage() }));
    } else if (req.url.startsWith('/gamechat')) {
      res.end(JSON.stringify(extra.chat || []));
    } else {
      res.end('{}');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('небольшой откат времени на первом опросе сохраняет ранних участников', async (t) => {
  const log = [100, 102, 101].map((time, id) => ({ id: id + 10, time }));
  const server = await fakeGame(() => log);
  t.after(() => server.close());
  const client = new WtClient({ port: server.address().port });
  const ids = [];
  client.on('damage', entry => ids.push(entry.id));
  await client.tick();
  assert.deepEqual(ids, [10, 11, 12]);
});

// На первом тике клиент всегда сообщает о начале боя (переход «ангар → бой»),
// поэтому в тестах считаем сбросы уже после него.
test('id сквозные по сессии: новый бой ловится по падению time', async (t) => {
  let log = [
    { id: 100, time: 600, msg: 'A (Т-80) уничтожил B (M1A2)' },
    { id: 101, time: 640, msg: 'A (Т-80) уничтожил C (M1A2)' },
  ];
  const server = await fakeGame(() => log);
  t.after(() => server.close());
  const { port } = server.address();

  const client = new WtClient({ host: '127.0.0.1', port });
  const seen = [];
  let resets = 0;
  client.on('damage', (d) => seen.push(d.id));
  client.on('reset', () => resets++);

  await client.tick();
  assert.deepEqual(seen, [100, 101]);
  const baseline = resets;

  // Следующий бой: id продолжают расти, а time начинается заново.
  log = log.concat([
    { id: 102, time: 30, msg: 'D (Leopard) уничтожил E (Т-72)' },
    { id: 103, time: 45, msg: 'D (Leopard) уничтожил F (Т-72)' },
  ]);
  await client.tick();

  assert.equal(resets - baseline, 1, 'падение time трактуется как новый бой');
  assert.deepEqual(seen, [100, 101, 102, 103]);
});

test('скользящее окно не вызывает ложных сбросов', async (t) => {
  let log = [
    { id: 200, time: 100, msg: 'A (Т-80) уничтожил B (M1A2)' },
    { id: 201, time: 110, msg: 'A (Т-80) уничтожил C (M1A2)' },
  ];
  const server = await fakeGame(() => log);
  t.after(() => server.close());
  const { port } = server.address();

  const client = new WtClient({ host: '127.0.0.1', port });
  let resets = 0;
  client.on('reset', () => resets++);

  await client.tick();
  const baseline = resets;

  // Старые записи вытеснены из окна, бой тот же самый.
  log = [
    { id: 201, time: 110, msg: 'A (Т-80) уничтожил C (M1A2)' },
    { id: 202, time: 130, msg: 'A (Т-80) уничтожил D (M1A2)' },
  ];
  await client.tick();

  assert.equal(resets - baseline, 0, 'сдвиг окна — не новый бой');
});

test('экран респавна не сбрасывает таблицу', async (t) => {
  const log = [
    { id: 500, time: 100, msg: 'Me (Т-80) уничтожил Foe (M1A2)' },
    { id: 501, time: 130, msg: 'Foe2 (Leopard) уничтожил Me (Т-80)' },
  ];
  // После смерти игра ненадолго отдаёт valid=false — это выбор техники,
  // а не конец боя.
  let inBattle = true;
  const server = await fakeGame(() => log, () => inBattle);
  t.after(() => server.close());
  const { port } = server.address();

  const client = new WtClient({ host: '127.0.0.1', port });
  const seen = [];
  client.on('damage', (entry) => seen.push(entry.id));
  let resets = 0;
  client.on('reset', () => resets++);

  await client.tick();
  const baseline = resets;

  inBattle = false;
  await client.tick();
  log.push({ id: 502, time: 132, msg: 'Ally (M4) уничтожил Enemy (Tiger)' });
  inBattle = true;
  await client.tick();
  await client.tick();
  assert.deepEqual(seen, [500, 501, 502]);

  assert.equal(resets - baseline, 0, 'респавн — не новый бой');
});

test('выход в ангар не сбрасывает таблицу — сброс на первом событии нового боя', async (t) => {
  let log = [
    { id: 400, time: 100, msg: 'A (Т-80) уничтожил B (M1A2)' },
    { id: 401, time: 120, msg: 'A (Т-80) уничтожил C (M1A2)' },
  ];
  let inBattle = true;
  const server = await fakeGame(() => log, () => inBattle);
  t.after(() => server.close());
  const { port } = server.address();

  const client = new WtClient({ host: '127.0.0.1', port });
  let resets = 0;
  const statuses = [];
  client.on('reset', () => resets++);
  client.on('status', (s) => statuses.push(s.status));

  await client.tick();
  const baseline = resets;

  // Ушли в ангар: прошлый бой должен остаться на экране.
  inBattle = false;
  await client.tick();
  await client.tick();
  assert.equal(resets - baseline, 0, 'в ангаре таблица не сбрасывается');
  assert.equal(statuses.at(-1), 'idle');

  // Вернулись в бой, но событий ещё нет — сбрасывать пока нечего и незачем.
  inBattle = true;
  await client.tick();
  assert.equal(resets - baseline, 0, 'без событий нового боя таблица цела');

  // Пошли события новой катки: время начинается заново — вот теперь сброс.
  log = log.concat([{ id: 402, time: 12, msg: 'D (Leopard) уничтожил E (Т-72)' }]);
  await client.tick();
  assert.equal(resets - baseline, 1, 'сброс на первом событии нового боя');
});

test('запуск посреди сессии не втягивает предыдущий бой', async (t) => {
  const log = [
    { id: 300, time: 500, msg: 'Old1 (Т-80) уничтожил Old2 (M1A2)' },
    { id: 301, time: 640, msg: 'Old1 (Т-80) уничтожил Old3 (M1A2)' },
    { id: 302, time: 20, msg: 'New1 (Leopard) уничтожил New2 (Т-72)' },
    { id: 303, time: 40, msg: 'New1 (Leopard) уничтожил New3 (Т-72)' },
  ];
  const server = await fakeGame(() => log);
  t.after(() => server.close());
  const { port } = server.address();

  const client = new WtClient({ host: '127.0.0.1', port });
  const seen = [];
  client.on('damage', (d) => seen.push(d.id));

  await client.tick();
  assert.deepEqual(seen, [302, 303], 'записи прошлого боя пропущены');
});

test('8111: команда до первого фрага, дубли чата и отдельный канал отключений', async t => {
  const extra = {chat:[{id:7, mode:'Team',sender:'Buddy',msg:'private'}],events:[]};
  const server = await fakeGame(() => [], () => true, extra);
  t.after(() => server.close());
  const client = new WtClient({port:server.address().port});
  const battle = new (require('../src/main/battle-state').BattleState)();
  let chats = 0;
  client.on('chat', entry => {
    assert.equal(entry.msg,undefined);
    chats++;
    battle.ingestChat(entry);
  });
  client.on('damage', entry => battle.ingest(entry));
  await client.tick();
  assert.equal(battle.snapshot().players[0].team,'ally');
  extra.events.push({id:9,time:8,msg:'Buddytd! kd?NET_PLAYER_DISCONNECT_FROM_GAME'});
  await client.tick();
  assert.equal(battle.snapshot().players[0].status,'left');
  assert.equal(chats,1);
});

test('старт в ангаре: 13:03 и смерть прошлого боя не попадают в новый состав', async t=>{
  let active=false;
  const damage=[{id:80,time:783,msg:'Enemy (A1) уничтожил Pilot (B2)'}];
  const extra={events:[{id:11,time:784,msg:'Enemytd! kd?NET_PLAYER_DISCONNECT_FROM_GAME'}]};
  const server=await fakeGame(()=>damage,()=>active,extra);
  t.after(()=>server.close());
  const client=new WtClient({port:server.address().port});
  const battle=new (require('../src/main/battle-state').BattleState)('Pilot');
  const seen=[];
  client.on('damage',d=>{seen.push(d.id);battle.ingest(d);});
  await client.tick();
  active=true;
  await client.tick();
  await client.tick();
  assert.deepEqual(seen,[]);
  assert.equal(battle.snapshot().clock,0);
  assert.equal(battle.snapshot().players.length,0);
  damage.push({id:81,time:7,msg:'Enemy (A1) уничтожил Pilot (B2)'});
  await client.tick();
  assert.deepEqual(seen,[81]);
  assert.equal(battle.snapshot().players.find(p=>p.nick==='Pilot').deaths,1);
});

test('после ангара первый пакет содержит старые и новые события',async t=>{
  let active=false;
  const server=await fakeGame(()=>active?[{id:120,time:783},{id:121,time:2}]:[],()=>active);
  t.after(()=>server.close());
  const client=new WtClient({port:server.address().port});
  const seen=[];
  client.on('damage',d=>seen.push(d.id));
  await client.tick();
  active=true;
  await client.tick();
  assert.deepEqual(seen,[121]);
});

test('после выбора техники продолжаем читать события уже идущего боя',async t=>{
  let active=false;
  const log=[{id:20,time:380}];
  const server=await fakeGame(()=>log,()=>active);
  t.after(()=>server.close());
  const client=new WtClient({port:server.address().port});
  const seen=[];
  client.on('damage',d=>seen.push(d.id));
  await client.tick();
  active=true;
  log.push({id:21,time:390});
  await client.tick();
  log.push({id:22,time:402});
  await client.tick();
  assert.deepEqual(seen,[21,22]);
});
