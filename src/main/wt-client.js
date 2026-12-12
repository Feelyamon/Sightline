'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const BASE_HOST = '127.0.0.1';
const BASE_PORT = 8111;
const POLL_MS = 1000;
const TIMEOUT_MS = 1500;
// Сколько неудачных тиков подряд терпим, прежде чем сказать «игра не запущена».
const OFFLINE_AFTER = 3;
// И сколько времени они должны длиться. Одних трёх тиков мало: на загрузке
// карты (ангар → бой, бой → ангар) игра занята и её веб-сервер молчит по
// десять-двадцать секунд. Три тика — это три секунды, и программа решала, что
// игру закрыли: со «Спрятать программу, когда игра закрыта» окно исчезало
// ровно в момент начала боя. Закрытую игру отличает от загрузки только
// длительность молчания, поэтому порог — по времени, с запасом на долгую
// загрузку на медленном диске.
const OFFLINE_GRACE_MS = 20_000;
// Насколько долгим должен быть перерыв «не в бою», чтобы считать его выходом в
// ангар, а не экраном респавна. Даже если перерыв окажется короче, новый бой
// всё равно опознается по падению времени в кил-фиде.
const IDLE_NEW_BATTLE_MS = 90_000;
// Допуск на неточность времени в журнале: настоящая смена боя даёт откат в
// сотни секунд, поэтому мелкие колебания новым боем не считаем.
const TIME_DROP_TOLERANCE = 15;

// Node 19+ по умолчанию держит keep-alive соединения. Встроенный веб-сервер
// War Thunder переиспользуемый сокет закрывает, и следующий запрос падает с
// ECONNRESET — из-за этого статус мигал «в бою / игра не запущена».
// Каждый запрос идёт по своему соединению.
const agent = new http.Agent({ keepAlive: false, maxSockets: 4 });

/** GET + JSON.parse. Реджектится и по сети, и по кривому телу — вызывающий решает. */
function getJson(pathname, { host = BASE_HOST, port = BASE_PORT } = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      host,
      port,
      path: pathname,
      timeout: TIMEOUT_MS,
      agent,
      headers: { Connection: 'close' },
    };
    const req = http.get(options, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} на ${pathname}`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          reject(new Error('Слишком большой ответ игры'));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          if (size > 4 * 1024 * 1024) return;
          resolve(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
        } catch (e) {
          reject(new Error(`Не JSON от ${pathname}: ${e.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Таймаут ${pathname}`)));
    req.on('error', reject);
  });
}

/**
 * Опрашивает локальный веб-сервер War Thunder.
 *
 * События:
 *   'status'  ({ status: 'offline'|'idle'|'battle', detail })
 *   'damage'  (entry)        — новая запись кил-фида
 *   'reset'   ()             — начался новый бой
 *   'error'   (Error)        — только неожиданные ошибки, не «игра выключена»
 */
class WtClient extends EventEmitter {
  constructor({
    mock = false,
    mockFile = null,
    host = BASE_HOST,
    port = BASE_PORT,
    offlineGraceMs = OFFLINE_GRACE_MS,
    now = Date.now,
  } = {}) {
    super();
    // Часы и порог подставляются тестами: ждать двадцать настоящих секунд
    // ради проверки загрузочного экрана незачем.
    this.offlineGraceMs = offlineGraceMs;
    this.now = now;
    // Когда началась текущая полоса неудач. null — последняя попытка удалась.
    this.failingSince = null;
    // Тик ещё идёт. Запрос с таймаутом длиннее интервала опроса иначе
    // накладывался на следующий, и неудачи считались вдвое быстрее.
    this.ticking = false;
    this.mock = mock;
    // Адрес настраивается только ради тестов с подставным сервером.
    this.host = host;
    this.port = port;
    // По умолчанию проигрываем запись реального боя — на ней видно все статусы.
    this.mockFile = mockFile || path.join(__dirname, '..', '..', 'fixtures', 'hudmsg-live.json');
    this.timer = null;
    this.lastEvt = 0;
    this.lastDmg = 0;
    this.status = 'offline';
    this.inBattle = false;
    this.mockQueue = null;
    this.failures = 0;
    this.mapSignature = null;
    this.started = false;
    this.lastTime = -1;
    this.lastChatId = 0;
    this.idleSince = null;
    this.skipHistory = false;
    this.initialIdleAt = null;
  }

  start() {
    if (this.timer) return;
    const run = async () => {
      if (this.ticking) return;
      this.ticking = true;
      try {
        await this.tick();
      } finally {
        this.ticking = false;
      }
    };
    run();
    this.timer = setInterval(run, POLL_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setStatus(status, detail = '') {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', { status, detail });
  }

  /**
   * Курсор здесь НЕ обнуляется: id в журнале сквозные по всей сессии игры и в
   * новом бою не начинаются заново. Обнуление заставило бы перечитать чужие
   * бои из скользящего окна.
   */
  beginNewBattle() {
    this.initialIdleAt = null;
    this.lastTime = -1;
    this.lastChatId = 0;
    this.emit('reset');
  }

  /**
   * Одиночная сетевая ошибка — норма: сервер игры иногда рвёт соединение.
   * Статус «игра не запущена» ставим только после нескольких неудач подряд
   * И после того, как молчание длится дольше загрузки карты (см.
   * OFFLINE_GRACE_MS), иначе он мигает на ровном месте и прячет окно в
   * начале каждого боя.
   */
  noteFailure(reason) {
    this.failures++;
    if (this.failingSince === null) this.failingSince = this.now();
    const long = this.now() - this.failingSince >= this.offlineGraceMs;
    if (this.failures >= OFFLINE_AFTER && long) {
      this.inBattle = false;
      // Причина уходит в лог, а не в интерфейс: «Игра не запущена» — уже
      // полный ответ, а «Таймаут /hudmsg» рядом с ним ничего не добавляет.
      if (reason) this.emit('debug', reason);
      this.setStatus('offline', '');
    }
  }

  /** Игра ответила — полоса неудач кончилась. */
  noteSuccess() {
    this.failures = 0;
    this.failingSince = null;
  }

  async tick() {
    if (this.mock) return this.tickMock();

    // map_info говорит, идёт ли бой, и по нему же опознаётся смена боя.
    let valid = false;
    let signature = null;
    try {
      const info = await getJson('/map_info.json', { host: this.host, port: this.port });
      valid = info?.valid !== false;
      // Отпечаток боя: счётчик генерации карты плюс её геометрия. Только на
      // курсоры hudmsg полагаться нельзя — в новом бою нумерация начинается
      // заново, сервер на старый lastDmg отдаёт пустоту, и приложение
      // продолжало показывать прошлый бой.
      signature = JSON.stringify([
        info?.map_generation ?? null,
        info?.grid_zero ?? null,
        info?.map_max ?? null,
        info?.grid_steps ?? null,
      ]);
      this.noteSuccess();
    } catch (e) {
      this.noteFailure('War Thunder не запущен или локальный API недоступен');
      return;
    }

    // valid=false бывает не только в ангаре, но и на экране выбора техники
    // после смерти. Поэтому сам по себе переход «не в бою → в бою» новым боем
    // НЕ считается — иначе таблица обнулялась после каждого респавна.
    // Сбрасываем только после долгого перерыва; короткий — это респавн.
    if (valid) {
      const gap = this.idleSince ? Date.now() - this.idleSince : 0;
      // Отпечаток карты меняется от боя к бою, а внутри боя постоянен
      // (проверено на живой игре). Но менять его мог и респавн, поэтому
      // доверяем ему только после перерыва «не в бою» — тогда сброс
      // происходит сразу на старте боя, не дожидаясь первого убийства.
      const mapChanged = this.mapSignature !== null && signature !== this.mapSignature;
      if (gap >= IDLE_NEW_BATTLE_MS || (this.idleSince && mapChanged)) {
        this.beginNewBattle();
        this.skipHistory = true;
      }
      // После короткого экрана выбора читаем с прежнего курсора: за паузу
      // в том же бою могли появиться новые записи.
      this.idleSince = null;
      this.inBattle = true;
      this.mapSignature = signature;
    } else if (this.inBattle) {
      this.inBattle = false;
      this.idleSince = this.idleSince || Date.now();
    }
    // Исход боя лежит в mission.json: пока идёт бой там "running", а по
    // окончании появляется результат. Точные значения зависят от режима,
    // поэтому строку отдаём как есть, а трактует её battle-result.js.
    let mission;
    try {
      mission = await getJson('/mission.json', { host: this.host, port: this.port });
      if (mission?.status || (valid && mission)) this.emit('mission', valid ? mission : { status: mission.status });
    } catch {
      // Не критично: без исхода бой всё равно запишется.
    }

    // Приписки нет намеренно: «В бою» и «В ангаре» переведены и сами по себе
    // понятны, а нелокализованный хвост рядом с ними выглядел бы недоделкой.
    this.setStatus(valid ? 'battle' : 'idle', '');
    if (!valid) {
      // Запуск из ангара. Запоминаем границу журнала до загрузки карты,
      // чтобы не потерять и первый настоящий фраг между двумя опросами.
      if (!this.started && this.mapSignature === null) {
        const firstIdle = this.initialIdleAt === null;
        this.initialIdleAt = this.now();
        if (firstIdle) {
          try {
            const old = await getJson('/hudmsg?lastEvt=0&lastDmg=0', { host: this.host, port: this.port });
            for (const d of Array.isArray(old?.damage) ? old.damage : [])
              if (Number.isFinite(d?.id)) this.lastDmg = Math.max(this.lastDmg, d.id);
            for (const e of Array.isArray(old?.events) ? old.events : [])
              if (Number.isFinite(e?.id)) this.lastEvt = Math.max(this.lastEvt, e.id);
          } catch {
            // Во время загрузки журнал иногда недоступен. Остаётся проверка времени.
          }
        }
      }
      return;
    }

    // Журнал запрашиваем целиком, а не с курсора. Курсорный запрос в новом бою
    // возвращал пустоту (нумерация начинается заново и оказывается ниже
    // курсора), и приложение продолжало показывать прошлый бой. Журнал одного
    // боя — сотни строк, перечитывать его раз в секунду ничего не стоит.
    let hud;
    try {
      hud = await getJson('/hudmsg?lastEvt=0&lastDmg=0', { host: this.host, port: this.port });
      this.noteSuccess();
    } catch (e) {
      this.noteFailure(e.message);
      return;
    }

    const damage = Array.isArray(hud?.damage) ? hud.damage : [];
    const events = Array.isArray(hud?.events) ? hud.events : [];

    // Журнал — скользящее окно на НЕСКОЛЬКО боёв сразу, а id сквозные по всей
    // сессии игры и в новом бою не обнуляются. Единственный надёжный признак
    // границы — поле time (секунды с начала боя): внутри боя оно только растёт,
    // а на стыке падает.

    // Иногда старый журнал впервые доступен только на карте. События,
    // которые старше самого боя, не должны запускать часы и подсчёт смертей.
    if (this.initialIdleAt !== null) {
      const limit = (this.now() - this.initialIdleAt) / 1000 + TIME_DROP_TOLERANCE;
      const boundary = (rows, cursor) => {
        let latest = 0, old = 0;
        for (const row of rows) {
          if (!Number.isFinite(row?.id)) continue;
          latest = Math.max(latest, row.id);
          if (row.time > limit) old = Math.max(old, row.id);
        }
        // После перезапуска игры номера могут снова начинаться с единицы.
        if (latest && latest < cursor) return old;
        return cursor || old;
      };
      this.lastDmg = boundary(damage, this.lastDmg);
      this.lastEvt = boundary(events, this.lastEvt);
      // Не фильтруем последующие события по времени: запуск мог прийтись
      // на экран выбора техники в уже идущем бою.
      if (damage.length) this.initialIdleAt = null;
    }

    // Возврат в бой из ангара: весь накопленный журнал — прошлые бои.
    if (this.skipHistory) {
      this.skipHistory = false;
      for (const e of events) if (Number.isFinite(e?.id)) this.lastEvt = Math.max(this.lastEvt, e.id);
      this.started = true;
      for (const d of damage) {
        if (typeof d?.id === 'number') this.lastDmg = Math.max(this.lastDmg, d.id);
      }
      return;
    }

    // Первый тик: приложение могло запуститься посреди сессии. Отматываем
    // курсор к началу текущего боя, чтобы не втянуть предыдущие.
    if (!this.started) {
      this.started = true;
      let start = 0;
      let latest = -1;
      for (let i = 0; i < damage.length; i++) {
        const time = damage[i]?.time;
        if (typeof time !== 'number') continue;
        if (time < latest - TIME_DROP_TOLERANCE) {
          start = i;
          latest = time;
        } else latest = Math.max(latest, time);
      }
      const prev = damage[start - 1];
      if (prev && typeof prev.id === 'number') this.lastDmg = Math.max(this.lastDmg, prev.id);
    }

    // Пропуск в нумерации означает, что часть строк кил-фида до нас не дошла:
    // журнал игры — скользящее окно, и всё, что из него выпало, потеряно
    // навсегда. Приложение могло подвиснуть, окно свернуться, игра икнуть.
    // Считать по таким данным КДА нельзя — бой помечается неполным.
    const fresh = damage.filter((d) => typeof d?.id === 'number' && d.id > this.lastDmg);
    if (this.started && this.lastDmg > 0 && fresh.length) {
      const firstNew = Math.min(...fresh.map((d) => d.id));
      const lost = firstNew - this.lastDmg - 1;
      if (lost > 0) this.emit('dataGap', { lost, from: this.lastDmg, to: firstNew });
    }

    for (const d of damage) {
      if (typeof d?.id !== 'number') continue;
      if (d.id <= this.lastDmg) continue; // уже отдавали
      this.lastDmg = d.id;

      // Время пошло назад — начался следующий бой. Сначала сброс, потом эта
      // запись уходит уже в новое состояние.
      if (typeof d.time === 'number') {
        if (d.time < this.lastTime - TIME_DROP_TOLERANCE) {
          this.beginNewBattle();
          if (mission) this.emit('mission', mission);
        }
        this.lastTime = Math.max(this.lastTime, d.time);
      }
      this.emit('damage', d);
    }
    for (const e of events) {
      if (typeof e?.id !== 'number' || e.id <= this.lastEvt) continue;
      this.lastEvt = e.id;
      if (/(?:NET_PLAYER_DISCONNECT_FROM_GAME|потерял(?:а)? связь|has lost connection|has disconnected|покинул(?:а)? бой|has left the battle)\s*$/i.test(e.msg))
        this.emit('damage', e);
    }

    // Командный чат виден только своей команде, поэтому его отправители —
    // гарантированно союзники. Это второй, независимый от кил-фида источник
    // для определения команд.
    try {
      const chat = await getJson(`/gamechat?lastId=${this.lastChatId}`, {
        host: this.host,
        port: this.port,
      });
      const cursor = this.lastChatId;
      for (const m of Array.isArray(chat) ? chat : []) {
        if (Number.isFinite(m?.id)) {
          if (cursor && m.id <= cursor) continue;
          this.lastChatId = Math.max(this.lastChatId, m.id);
        }
        if (m?.sender) this.emit('chat', { sender: m.sender, mode: m.mode, enemy: m.enemy });
      }
    } catch {
      // Чат — приятное дополнение, без него всё работает.
    }
  }

  /** Мок-режим: проигрывает записанный бой по несколько строк за тик. */
  tickMock() {
    if (this.mockQueue === null) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.mockFile, 'utf8'));
        this.mockQueue = Array.isArray(raw) ? raw.slice() : (raw.damage || []).slice();
      } catch (e) {
        this.mockQueue = [];
        this.emit('error', new Error(`Не читается мок-файл: ${e.message}`));
      }
      this.beginNewBattle();
    }
    this.setStatus('battle', 'Мок-режим: воспроизведение записанного боя');
    for (let i = 0; i < 3 && this.mockQueue.length; i++) {
      this.emit('damage', this.mockQueue.shift());
    }
  }
}

module.exports = { WtClient, getJson, OFFLINE_GRACE_MS, OFFLINE_AFTER };
