'use strict';

const { parseMessage } = require('./killfeed-parser');
const { classify, displayName, learn, isEntityNick } = require('./vehicle-class');

const isDrone = (vehicle) => !!vehicle && classify(vehicle) === 'drone';

/**
 * Ключ, по которому один и тот же игрок узнаётся в разных строках кил-фида.
 *
 * Игра пишет ник не всегда одинаково: рядом с ним появляются значки из своего
 * шрифта (в записи живого боя это, например, «⋇» перед именем и «◍» перед
 * техникой), и в строке про награду набор значков может отличаться от строки
 * про убийство. Из-за этого один человек заводился в таблице дважды: фраги
 * доставались одной записи, награда — второй, и обе висели рядом.
 *
 * Убираем известный игровой значок в начале слова. Обычные знаки ника
 * сохраняем: Pilot_1 и Pilot1 могут быть разными участниками.
 * Регистр тоже приводим к одному: «Player» и «player» одновременно в бою не
 * встретятся, а разъехаться по регистру строки могут.
 */
function foldNick(nick) {
  return String(nick || '')
    .toLowerCase()
    .normalize('NFC')
    // В наградах «^TAG^ Ник» приходит как «⋇ TAG^ Ник»: значок с
    // пробелом заменяет открывающий знак. Сам тег и ник сохраняем.
    .replace(/^⋇\s+([\p{L}\p{N}_]+)(\^)\s+(?=\S)/u, '$2$1$2 ')
    .replace(/(^|\s)⋇+(?=\S)/gu, '$1').trim();
}

// Формы тегов, встречающиеся в сохранённом кил-фиде.
const CLAN_PREFIX = /^(?:\[[^\]\s]+\]|([=*^.\-])[^\s]+?\1|┾[^\s]+┿)\s+/u;

/**
 * Событие про игровую сущность, а не про игрока: сбитый дрон под ИИ, ракета.
 * Такие строки игнорируем целиком — в том числе не даём за них фраг. Игра шлёт
 * на один дрон две строки («фатальное повреждение владельцу» и «уничтожил
 * [ии] Recon Micro»), и без этого стрелку начислялось лишнее убийство.
 */
const isEntityTarget = (participant) =>
  !!participant && (isEntityNick(participant.nick) || isDrone(participant.vehicle));

/**
 * Union-Find с чётностью: рёбра означают «эти двое в РАЗНЫХ командах».
 * Позволяет раскрасить кил-фид в две команды, не имея от игры признака команды.
 */
class ParityUnionFind {
  constructor() {
    this.parent = new Map(); // nick -> parent nick
    this.parity = new Map(); // nick -> чётность относительно родителя (0/1)
    this.rank = new Map();
    this.conflicts = 0; // тимкиллы и прочие противоречия
  }

  add(nick) {
    if (this.parent.has(nick)) return;
    this.parent.set(nick, nick);
    this.parity.set(nick, 0);
    this.rank.set(nick, 0);
  }

  /** @returns {{root: string, parity: 0|1}} */
  find(nick) {
    this.add(nick);
    let p = this.parent.get(nick);
    if (p === nick) return { root: nick, parity: 0 };
    const up = this.find(p);
    const parity = (this.parity.get(nick) + up.parity) % 2;
    this.parent.set(nick, up.root); // сжатие пути
    this.parity.set(nick, parity);
    return { root: up.root, parity };
  }

  /** relation: 1 — разные команды, 0 — одна команда. */
  union(a, b, relation) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra.root === rb.root) {
      if ((ra.parity + rb.parity) % 2 !== relation % 2) this.conflicts++;
      return;
    }
    // Чётность нового ребра между корнями.
    const edge = (ra.parity + rb.parity + relation) % 2;
    const rankA = this.rank.get(ra.root);
    const rankB = this.rank.get(rb.root);
    if (rankA < rankB) {
      this.parent.set(ra.root, rb.root);
      this.parity.set(ra.root, edge);
    } else {
      this.parent.set(rb.root, ra.root);
      this.parity.set(rb.root, edge);
      if (rankA === rankB) this.rank.set(ra.root, rankA + 1);
    }
  }

  /** Чётность относительно опорного ника, либо null если они не связаны. */
  parityTo(nick, reference) {
    if (!reference || !this.parent.has(nick) || !this.parent.has(reference)) return null;
    const a = this.find(nick);
    const b = this.find(reference);
    if (a.root !== b.root) return null;
    return (a.parity + b.parity) % 2;
  }
}

// Маска возможных сторон: 1 — своя, 2 — чужая, 3 — есть доводы за обе.
// Обходим слой за слоем от известных союзников. На одном расстоянии
// учитываем все пути до передачи результата следующему слою.
function spreadSides(links, layer) {
  const sides = new Map();
  while (layer.size) {
    for (const [nick, mask] of layer) sides.set(nick, mask);
    const next = new Map();
    for (const [nick, mask] of layer) {
      for (const [other, relations] of links.get(nick) || []) {
        if (sides.has(other)) continue;
        const opposite = ((mask & 1) << 1) | ((mask & 2) >> 1);
        const inferred = ((relations & 1) ? mask : 0) | ((relations & 2) ? opposite : 0);
        next.set(other, (next.get(other) || 0) | inferred);
      }
    }
    layer = next;
  }
  return sides;
}

function inferSides(links, allies, enemies, damage) {
  const anchors = new Map([...allies].map(nick => [nick, 1]));
  for (const nick of enemies) if (!allies.has(nick)) anchors.set(nick, 2);
  const sides = spreadSides(links, anchors);
  // Prefer paths with no damage edges. Cross at most one weak edge,
  // only with another combat link or a second matching witness.
  const seeds = new Map();
  for (const [nick, contacts] of damage) {
    if (sides.has(nick)) continue;
    const witnesses = [...contacts].filter(other => sides.has(other));
    if (!witnesses.length) continue;
    const vote = sides.get(witnesses[0]);
    if (vote === 3 || witnesses.some(other => sides.get(other) !== vote)) {
      seeds.set(nick, 3);
    } else if (witnesses.length > 1 || links.has(nick) || links.has(witnesses[0])) {
      seeds.set(nick, vote === 1 ? 2 : 1);
    }
  }
  if (seeds.size) {
    const inferred = spreadSides(links, seeds);
    for (const [nick, mask] of inferred) if (!sides.has(nick)) sides.set(nick, mask);
  }
  return sides;
}

/** Состояние одного боя: игроки, их K/D и техника. Живёт до battle:reset. */
class BattleState {
  constructor(selfNick = '') {
    this.selfNick = (selfNick || '').trim();
    // Живут дольше одного боя: отряд и друзья не меняются от катки к катке,
    // а reset() зовётся на каждой.
    this.squadNicks = new Set();
    this.squadDisplay = new Map();
    this.friendNicks = new Set();
    this.userNicks = new Set();
    this.reset();
  }

  reset() {
    // Display hints only, never included in the persisted or shared snapshot.
    this.chatNames = new Set();
    /** @type {Map<string, {nick, kills, deaths, vehicles: string[], lastVehicle: string|null, lastSeen: number}>} */
    this.players = new Map();
    // Свёрнутый ник → написание, под которым игрок уже заведён. Канонической
    // становится первая встреченная форма: она почти всегда приходит из строки
    // об убийстве, а там игра пишет ник чище всего.
    /** @type {Map<string, string>} */
    this.byFold = new Map();
    // Кто кого убивал: «убийца\u0000жертва» → сколько раз. Нужно для досье
    // («против тебя 8/3») — по-другому счёт личных встреч не восстановить.
    this.duels = new Map();
    this.teams = new ParityUnionFind();
    this.teamLinks = new Map();
    this.unparsed = [];
    // Ники, замеченные в командном чате: он виден только своей команде.
    this.chatAllies = new Set();
    this.chatEnemies = new Set();
    this.missionKind = 'unknown';
    this.damageLinks = new Map();
    this.lastFatal = new Map();
    // Отряд виден только по чату: игра списком его не отдаёт. Значит, набор
    // заведомо неполный — молчаливый сокомандник в него не попадёт.
    this.squadMates = new Set();
    // Кто убил меня последним — цель для «Око за око». Живёт, пока месть
    // ещё возможна.
    this.revengeTarget = null;
    this.events = 0;
    this.startedAt = Date.now();
  }

  observeMission(mission) {
    if (Array.isArray(mission?.objectives) && mission.objectives.length) this.missionKind = 'mission';
    else if (mission?.objectives === null && this.missionKind === 'unknown') this.missionKind = 'possibleTest';
  }

  // Chat and disconnect notifications alone never qualify a session for storage.
  canRecord() {
    if (this.missionKind === 'possibleTest') return false;
    let participants = 0;
    for (const p of this.players.values()) {
      if (p.sorties.some(s => s.vehicle) && ++participants >= 2) return true;
    }
    return false;
  }

  setSelfNick(nick) {
    this.selfNick = (nick || '').trim();
  }

  linkTeams(a, b, relation) {
    if (a === b) return;
    const bit = 1 << relation;
    if ((this.teamLinks.get(a)?.get(b) || 0) & bit) return;
    for (const [from, to] of [[a, b], [b, a]]) {
      if (!this.teamLinks.has(from)) this.teamLinks.set(from, new Map());
      const links = this.teamLinks.get(from);
      links.set(to, (links.get(to) || 0) | bit);
    }
    this.teams.union(a, b, relation);
  }

  /**
   * Кто в бою свой заведомо, без всякого кил-фида.
   *
   * @param {{squad?: string[], friends?: string[]}} known
   *   squad   — игровые ники отряда, собранного в программе. Это ЯКОРЬ: они
   *             привязываются к моей стороне, и их жертвы сразу становятся
   *             противниками. Ради этого всё и затевалось — иначе половина
   *             лобби висит неопознанной, пока цепочка убийств не дотянется
   *             до меня.
   *   friends — игровые ники всех друзей. Только отметка в таблице; в
   *             определении команд не участвуют. Друг может оказаться и в
   *             чужой команде, и записать его в союзники значило бы
   *             раскрасить таблицу неправильно.
   *   users   — игровые ники тех, у кого есть аккаунт в программе. Тоже
   *             только отметка: то, что человек пользуется программой, о его
   *             команде не говорит ничего. Зато говорит другое — этот бой
   *             будет кому подтвердить.
   */
  setKnownPlayers({ squad = [], friends = [], users = null } = {}) {
    this.squadNicks = new Set(squad.map((n) => foldNick(n)).filter(Boolean));
    // Свёрнутый ник → как он написан у человека. Свёртка нужна для сравнения,
    // а показывать в окне надо то, что человек сам вводил.
    this.squadDisplay = new Map(
      squad.map((n) => [foldNick(n), String(n || '').trim()]).filter(([f]) => f)
    );
    this.friendNicks = new Set(friends.map((n) => foldNick(n)).filter(Boolean));
    // null означает «не спрашивали», пустой массив — «спросили, никого нет».
    // Разные вещи: в первом случае показывать нечего, во втором есть что.
    if (users) this.userNicks = new Set(users.map((n) => foldNick(n)).filter(Boolean));
  }

  /**
   * Вливает якорь другого пользователя программы, оказавшегося в этом же бою.
   *
   * ЗАЧЕМ. Кил-фид у всех одинаковый, различается только якорь: каждый клиент
   * знает лишь то, в какой команде он сам. Пока цепочка убийств не дотянулась
   * до меня, половина лобби висит в «команда не определена». Сосед по бою даёт
   * вторую точку отсчёта, и висящая группа определяется сразу.
   *
   * КАК ЭТО РАБОТАЕТ БЕЗ ЗНАНИЯ ЕГО СТОРОНЫ. Сервер отдаёт его две группы как
   * есть и не переворачивает их — он и не может, свою сторону знает только сам
   * клиент. Но переворачивать и не нужно: мы говорим графу лишь то, что внутри
   * каждой группы люди между собой союзники, а между группами — противники.
   * Куда эта конструкция «повернётся» относительно меня, граф разберётся сам,
   * как только хоть один из этих ников окажется связан с моей стороной. Если
   * не окажется — получится отдельная связка «эти против тех», и в таблице она
   * так и показывается парой.
   *
   * Ошибиться здесь дороже, чем промолчать: неверная сторона красит всю
   * таблицу наоборот, а «не знаю» — всего лишь оставляет её серой.
   */
  applyPeerAnchor({ allies = [], enemies = [] } = {}) {
    // Берём только тех, кого видим сами. Ник, которого в нашем бою нет, — это
    // либо чужой бой, либо тот, кого игра нам ещё не показала; во втором
    // случае он появится сам и тогда же встанет на место.
    const свои = allies.map((n) => this.matchExisting(n)).filter(Boolean);
    const чужие = enemies.map((n) => this.matchExisting(n)).filter(Boolean);

    // Внутри группы — союзники.
    for (let i = 1; i < свои.length; i++) this.linkTeams(свои[0], свои[i], 0);
    for (let i = 1; i < чужие.length; i++) this.linkTeams(чужие[0], чужие[i], 0);
    // Между группами — противники. Одной связи достаточно: остальное граф
    // достроит сам.
    if (свои.length && чужие.length) this.linkTeams(свои[0], чужие[0], 1);
  }

  player(nick) {
    // Сначала пытаемся узнать в этом написании кого-то из уже известных: без
    // этого каждая новая форма ника заводила бы отдельного игрока.
    nick = this.matchExisting(nick) || String(nick || '').trim();
    let p = this.players.get(nick);
    if (!p) {
      p = {
        nick,
        kills: 0,
        deaths: 0,
        // Ассистов игра в кил-фиде не публикует — считаем сами: кто повредил
        // жертву до гибели, но добил не он. Это вывод, а не факт из игры.
        assists: 0,
        // Кто успел повредить этого игрока с момента последней гибели.
        damagers: new Set(),
        // Каждый вылет — отдельная запись: техника, фраги на ней и чем кончился.
        // Респавн на той же технике даёт новую запись, а не продолжает старую.
        sorties: [],
        status: 'unknown', // alive | dead | left | unknown
        lastSeen: 0,
        // Награды за бой: название → сколько раз получена.
        awards: new Map(),
      };
      this.players.set(nick, p);
      this.byFold.set(foldNick(nick), nick);
      this.teams.add(nick);
    }
    return p;
  }

  /** Текущий (последний) вылет игрока. */
  currentSortie(p) {
    return p.sorties.length ? p.sorties[p.sorties.length - 1] : null;
  }

  /**
   * Отмечает, что игрока видели живым в этой технике.
   *
   * Новый вылет заводится, когда сменилась техника или предыдущий вылет
   * закончился уничтожением — так «выкатил снова тот же танк» не сливается
   * с прошлой жизнью.
   */
  seen(participant, at, { alive = true } = {}) {
    if (!participant || !participant.nick) return null;
    const p = this.player(participant.nick);
    if (p.status === 'left' && at > p.lastSeen + 2 && participant.vehicle) p.status = 'alive';
    p.lastSeen = at;

    const vehicle = participant.vehicle || null;
    let cur = this.currentSortie(p);
    const needNew =
      !cur ||
      cur.destroyed ||
      (vehicle && cur.vehicle !== vehicle) ||
      (vehicle && cur.vehicle === null);

    if (needNew) {
      // Запись без техники («ещё не выехал») не плодим повторно.
      if (!vehicle && cur && cur.vehicle === null && !cur.destroyed) {
        // нечего добавлять
      } else {
        cur = { vehicle, kills: 0, destroyed: false, from: at, to: at };
        p.sorties.push(cur);
      }
    } else if (vehicle && cur.vehicle === null) {
      cur.vehicle = vehicle;
    }

    cur = this.currentSortie(p);
    if (cur) cur.to = at;
    if (alive && p.status !== 'left') p.status = 'alive';
    return p;
  }

  /**
   * Ведёт цель для «Око за око» — последнего, кто меня убил.
   * Отметка снимается, когда медаль уже не получить: я отомстил, его убил
   * кто-то другой, или он сам разбился. Если меня убил кто-то ещё — цель
   * меняется на него.
   */
  updateRevenge(killerNick, victimNick) {
    const me = this.resolveSelf();
    if (!me) return;

    if (victimNick === me) {
      this.revengeTarget = killerNick; // новый обидчик
      return;
    }
    // Цель погибла — не важно, от моей руки или чужой.
    if (victimNick === this.revengeTarget) this.revengeTarget = null;
  }

  addDuel(killer, victim) {
    // Разделитель — нулевой символ: в никах бывают пробелы и почти любые
    // печатные символы, а этот появиться не может.
    const key = `${killer}\u0000${victim}`;
    this.duels.set(key, (this.duels.get(key) || 0) + 1);
  }

  /** Фраг идёт и в общий счёт, и в счёт текущего вылета. */
  addKill(p) {
    p.kills++;
    const cur = this.currentSortie(p);
    if (cur) cur.kills++;
  }

  /**
   * Смерть закрывает текущий вылет и раздаёт ассисты всем, кто повредил
   * жертву до этого, кроме самого добившего.
   */
  addDeath(p, killerNick = null) {
    p.deaths++;
    const cur = this.currentSortie(p);
    if (cur) cur.destroyed = true;
    if (p.status !== 'left') p.status = 'dead';

    for (const nick of p.damagers) {
      if (nick === killerNick || nick === p.nick) continue;
      this.player(nick).assists++;
    }
    p.damagers.clear();
  }

  /**
   * Сообщение из /gamechat. Командный и отрядный чат до чужой команды не
   * доходят, поэтому их отправитель — точно союзник. Общий чат («Все»)
   * используется только при явном логическом enemy=true.
   */
  ingestChat(entry) {
    const mode = String(entry?.mode || '').trim().replace(/^\[|\]$/g, '');
    const sender = typeof entry?.sender === 'string' ? entry.sender.trim() : '';
    if (!sender || sender.length > 100 || /[\x00-\x1f]/.test(sender) || isEntityNick(sender)) return false;

    if (this.chatNames.size < 128) this.chatNames.add(sender);
    // Чат отряда и чат команды различаем: отряд — это те, с кем игрок зашёл
    // в бой сам, а команда набрана подбором. Для доверия к статистике разница
    // принципиальная (см. ПРИЛОЖЕНИЕ V плана), да и в таблице отряд полезно
    // видеть отдельно.
    const isSquad = /^(?:отряд|squad)$/i.test(mode);
    const isTeam = isSquad || /^(?:команда|командный|team)$/i.test(mode);
    const hostile = !isTeam && /^(?:all|global|все|общий)$/i.test(mode) && entry.enemy === true;
    if ((!isTeam && !hostile) || (isTeam && entry.enemy === true)) return false;
    const p = this.player(sender);
    if (hostile) this.chatEnemies.add(p.nick);
    else this.chatAllies.add(p.nick);
    if (isSquad) this.squadMates.add(p.nick);
    return true;
  }

  observeActor(actor, at) {
    const known = this.players.get(this.matchExisting(actor?.nick));
    const last = known && this.currentSortie(known);
    // A projectile already in flight is not evidence of another spawn.
    if (last?.destroyed && actor?.vehicle && last.vehicle === actor.vehicle && at >= last.to && at - last.to <= 2)
      return known;
    return this.seen(actor, at);
  }

  /** Обрабатывает одну запись журнала. */
  ingest(entry) {
    const disconnect = /^(.+?)td!\s*kd\?NET_PLAYER_DISCONNECT_FROM_GAME\s*$/i.exec(String(entry?.msg || ''));
    if (disconnect) {
      const known = this.players.get(this.matchExisting(disconnect[1]));
      if (known && (!Number.isFinite(entry.time) || entry.time >= known.lastSeen)) {
        known.status = 'left';
        known.lastSeen = entry.time ?? known.lastSeen;
      }
      return { type: 'noise' };
    }
    const at = typeof entry?.time === 'number' ? entry.time : Date.now();
    const parsed = parseMessage(entry?.msg);
    this.events++;
    // A bare module lacks the enclosing player's nickname and outer parentheses.
    const moduleOnly = part => part && /^(СОУ|СОЦ|ПУ|РЛС|TELAR|TEL|RADAR)$/iu.test(part.vehicle)
      && /^(?:IRIS[- ]T|SAMP\/T|Patriot|NASAMS|Buk|Бук|С-300)(?:\s|$)/iu.test(part.nick);
    if (moduleOnly(parsed.actor) || moduleOnly(parsed.victim) || isEntityNick(parsed.actor?.nick)) return { type: 'noise' };

    // «Сбил X (машина)» — значит машина летала. Вертолёт от самолёта глагол
    // не отличает, поэтому пишем самолёт только если шаблоны молчат.
    if (parsed.victimAir && parsed.victim?.vehicle) {
      learn(parsed.victim.vehicle, 'plane');
    }

    // A fatal blow, a hit and a shot-down line can all name one loss.
    if (parsed.victim?.vehicle && Number.isFinite(entry.time)) {
      const victim = this.matchExisting(parsed.victim.nick) || parsed.victim.nick;
      const previous = this.lastFatal.get(victim);
      const fatal = /фатальн|fatal blow|final blow/i.test(parsed.verb || '');
      if (previous && at >= previous.at && at - previous.at <= 1 &&
          previous.vehicle === parsed.victim.vehicle &&
          (parsed.type === 'damage' || (parsed.type === 'kill' && (fatal || previous.fatal)))) {
        return parsed;
      }
      if (parsed.type === 'kill') this.lastFatal.set(victim, { at, fatal, vehicle: parsed.victim.vehicle });
    }

    switch (parsed.type) {
      case 'kill': {
        const killer = this.observeActor(parsed.actor, at);
        // Дрон или ракета — не потеря машины и не фраг по игроку.
        if (isEntityTarget(parsed.victim)) break;
        const victim = this.seen(parsed.victim, at);
        if (!killer || !victim || killer.nick === victim.nick) {
          if (victim) this.addDeath(victim);
          break;
        }
        this.addKill(killer);
        this.addDeath(victim, killer.nick);
        this.addDuel(killer.nick, victim.nick);
        this.updateRevenge(killer.nick, victim.nick);
        this.linkTeams(killer.nick, victim.nick, 1);
        break;
      }
      case 'damage': {
        // Счёт не меняем: важна только засветившаяся техника.
        const attacker = this.observeActor(parsed.actor, at);
        if (isEntityTarget(parsed.victim)) break;
        const damaged = this.seen(parsed.victim, at);
        if (attacker && damaged && attacker.nick !== damaged.nick) {
          for (const [a, b] of [[attacker.nick, damaged.nick], [damaged.nick, attacker.nick]]) {
            if (!this.damageLinks.has(a)) this.damageLinks.set(a, new Set());
            this.damageLinks.get(a).add(b);
          }
          // Запоминаем для ассиста: если жертву добьёт кто-то другой, этот
          // урон превратится в ассист.
          damaged.damagers.add(attacker.nick);
        }
        break;
      }
      case 'award': {
        // Награду могут выдать посмертно. Для известного вылета она
        // обновляет только награды, а не технику и статус.
        const known = this.players.get(this.matchExisting(parsed.actor?.nick));
        const p = known && (known.sorties.length || known.status === 'left')
          ? known : this.seen(parsed.actor, at);
        if (p) {
          p.lastSeen = at;
          const prev = p.awards.get(parsed.award) || { count: 0, tier: 0 };
          // «: x3» — это итог, а не прибавка, поэтому берём большее.
          // Уровень тоже растёт по ходу боя: «Тактик I» сменяется «Тактик II»,
          // и это одна награда, а не две.
          p.awards.set(parsed.award, {
            count: Math.max(prev.count, parsed.count),
            tier: Math.max(prev.tier, parsed.tier || 0),
          });
        }
        break;
      }
      case 'selfDeath': {
        if (isEntityTarget(parsed.victim)) break;
        // «Сбит» и «разбился» могут описывать одну потерю. Склеиваем
        // лишь соседние по игровому времени сообщения о той же машине.
        const known = this.players.get(this.matchExisting(parsed.victim?.nick));
        const last = known && this.currentSortie(known);
        if (last?.destroyed && parsed.victim?.vehicle && last.vehicle === parsed.victim.vehicle &&
            typeof entry.time === 'number' && at >= last.to && at - last.to <= 1) break;
        const victim = this.seen(parsed.victim, at);
        if (victim) {
          this.addDeath(victim);
          this.updateRevenge(null, parsed.victim.nick);
        }
        break;
      }
      case 'left': {
        // Техники в строке нет, поэтому игрока «живым» не помечаем.
        const nick = parsed.victim?.nick;
        if (!nick || isEntityNick(nick)) break;
        const p = this.player(this.matchExisting(nick) || nick);
        if (at < p.lastSeen) break;
        p.lastSeen = at;
        p.status = 'left';
        break;
      }
      case 'noise':
        break;
      default:
        // Копим для дев-лога: по этим строкам дописываются глаголы в verbs.js.
        if (entry?.msg) {
          this.unparsed.push(String(entry.msg));
          if (this.unparsed.length > 200) this.unparsed.shift();
        }
    }
    return parsed;
  }

  /**
   * Находит игрока по введённому нику. В кил-фиде ник идёт вместе с клан-тегом
   * («[CLAN] Username»), а пользователь вводит его без тега — поэтому кроме
   * точного совпадения принимаем «<тег> <ник>». Если так совпало несколько
   * игроков, не угадываем и возвращаем null.
   */
  resolveSelf() {
    return this.matchExisting(this.selfNick);
  }

  /**
   * Ищет среди уже известных игроков того, кто скрывается за этим написанием
   * ника. Строки о выходе из боя иногда приходят без клан-тега, и без такого
   * сопоставления в таблице заводился бы игрок-двойник.
   * Возвращает null, если однозначного соответствия нет.
   */
  matchExisting(nick) {
    const name = (nick || '').trim();
    if (!name) return null;
    if (this.players.has(name)) return name;

    // Та же строка с точностью до значков игры и регистра — это тот же игрок.
    // Ник из одних значков сворачивается в пустую строку; такие не сравниваем,
    // иначе все они слились бы в одного человека.
    const fold = foldNick(name);
    if (fold) {
      const known = this.byFold.get(fold);
      if (known) return known;
    }

    const known = [...this.players.keys()];
    // «Username» ↔ «[CLAN] Username» — в любую сторону.
    const bare = fold.replace(CLAN_PREFIX, '');
    const matches = known.filter(k => {
      const candidate = foldNick(k);
      return bare !== fold ? candidate === bare :
        candidate !== fold && candidate.replace(CLAN_PREFIX, '') === fold;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  /** Снапшот для UI. Он маленький — шлём целиком, без диффов. */
  snapshot({ includeChatOnly = true } = {}) {
    const ref = this.resolveSelf();

    // И я, и авторы командного чата привязываются к «моей стороне». Их жертвы
    // автоматически становятся противниками.
    const allies = new Set(ref ? [ref] : []);
    for (const nick of this.chatAllies) {
      const known = this.matchExisting(nick);
      if (known) allies.add(known);
    }
    // Отряд из программы — такой же якорь, как я сам. Он и даёт то ускорение,
    // ради которого заводились друзья: сокомандник, засветившийся в кил-фиде
    // раньше меня, сразу тянет за собой всех, кого он убил, в противники.
    const squadHere = new Set([...this.squadDisplay.values()].map(n => this.matchExisting(n)).filter(Boolean));
    for (const nick of squadHere) allies.add(nick);
    const sides = inferSides(this.teamLinks, allies, this.chatEnemies, this.damageLinks);
    // Если граф делит известных союзников на две стороны, в этой группе
    // есть противоречие. Считаем один раз независимо от частоты обновления UI.
    const anchorMasks = new Map();
    for (const nick of allies) {
      const { root, parity } = this.teams.find(nick);
      anchorMasks.set(root, (anchorMasks.get(root) || 0) | (1 << parity));
    }
    const chatSquad = new Set([...this.squadMates].map(n => this.matchExisting(n)).filter(Boolean));

    const rows = [];
    for (const p of this.players.values()) {
      if (!includeChatOnly && !p.sorties.length && p.status === 'unknown') continue;
      const sideMask = sides.get(p.nick);
      // Даже без привязки к моей стороне граф знает, кто против кого.
      // Отдаём это, чтобы неопознанных можно было развести на две стороны,
      // а не валить в одну кучу.
      const comp = this.teams.find(p.nick);
      const cur = this.currentSortie(p);
      const alive = p.status === 'alive';
      rows.push({
        nick: p.nick,
        vehicleSummary: summarizeVehicles(p.sorties),
        kills: p.kills,
        deaths: p.deaths,
        assists: p.assists,
        status: p.status,
        // Техника «сейчас» — только пока игрок жив; иначе он в ангаре и что
        // выкатит дальше, кил-фид ещё не знает.
        currentVehicle: alive && cur && !cur.destroyed ? cur.vehicle : null,
        // На чём его сожгли последний раз.
        killedOn: cur && cur.destroyed ? cur.vehicle : null,
        // Класс считаем здесь: в renderer модулей main нет.
        currentClass: alive && cur && !cur.destroyed ? classify(cur.vehicle) : null,
        killedOnClass: cur && cur.destroyed ? classify(cur.vehicle) : null,
        sorties: p.sorties.map((s) => ({
          ...s,
          class: classify(s.vehicle),
          label: displayName(s.vehicle),
        })),
        vehicles: [...new Set(p.sorties.map((s) => s.vehicle).filter(Boolean))],
        lastSeen: p.lastSeen,
        // Для неопознанных: к какой группе связей принадлежит игрок и на какой
        // он стороне внутри неё. Позволяет развести их на два лагеря, даже
        // когда неизвестно, какой из них мой.
        component: sideMask === 3 ? p.nick : comp.root,
        side: comp.parity,
        awards: [...p.awards].map(([name, a]) => ({ name, count: a.count, tier: a.tier })),
        isRevengeTarget: p.nick === this.revengeTarget,
        isSelf: ref !== null && p.nick === ref,
        // Отряд: либо человек написал в отрядный чат, либо он в отряде,
        // собранном в программе. Первое игра показывает не всегда — молчаливый
        // сокомандник в чат не попадёт, — второе не зависит от игры вовсе.
        inSquad: chatSquad.has(p.nick) || squadHere.has(p.nick),
        // Друг — только отметка в таблице. На определение команд не влияет:
        // друг вполне может оказаться в чужой команде.
        isFriend: this.friendNicks.has(foldNick(p.nick)),
        // Пользуется программой. На команду не влияет никак — это про то,
        // что бой будет кому подтвердить.
        isUser: this.userNicks.has(foldNick(p.nick)),
        team: sideMask === 1 ? 'ally' : sideMask === 2 ? 'enemy' : 'unknown',
      });
    }
    // Вышедшие из боя — вниз: они уже не угрожают.
    rows.sort(
      (a, b) =>
        Number(a.status === 'left') - Number(b.status === 'left') ||
        b.kills - a.kills ||
        a.deaths - b.deaths ||
        a.nick.localeCompare(b.nick)
    );

    // Часы боя: время последнего события, к нему считается «видели N назад».
    const clock = rows.reduce((m, r) => Math.max(m, r.lastSeen || 0), 0);

    // Дуэли отдаём разобранными, чтобы база не парсила ключи заново.
    const duels = [...this.duels].map(([key, count]) => {
      const [killer, victim] = key.split('\u0000');
      return { killer, victim, count };
    });

    return {
      players: rows,
      duels,
      revengeTarget: this.revengeTarget,
      knownPlayers: rows.length,
      alivePlayers: rows.filter((r) => r.status === 'alive').length,
      // Сколько участников боя пользуются программой, кроме меня. Это и есть
      // ответ на вопрос «зачем нужны остальные пользователи»: столько человек
      // смогут подтвердить этот бой.
      usersInBattle: rows.filter((r) => r.isUser && !r.isSelf).length,
      // Кого человек записал в отряд, а в бою не видно.
      //
      // ЭТО НЕ ОБВИНЕНИЕ И НИ НА ЧТО НЕ ВЛИЯЕТ. Игра показывает в кил-фиде
      // только тех, кто кого-то убил или повредил. Сокомандник, который ещё
      // ничего не успел, разбился сам или просто едет молча, в ленту не
      // попадает вовсе — и это не отличить от «его тут нет». Отсутствие
      // данных здесь трактуется в пользу игрока: якорь по такому человеку
      // просто не срабатывает, потому что привязывать нечего.
      //
      // Чего здесь НЕЛЬЗЯ делать ни при каких условиях — отменять из-за этого
      // бой. Список отряда человек набирает сам, и «бой не считается, если в
      // отряде есть отсутствующий» означало бы, что любой неудачный бой
      // отменяется добавлением в отряд кого угодно. Это та же лазейка, что
      // закрыта в этапе 10 про удаление боёв, только с другого конца.
      squadMissing: [...this.squadNicks]
        .filter((folded) => !this.matchExisting(this.squadDisplay.get(folded)))
        .map((folded) => this.squadDisplay.get(folded) || folded),
      clock,
      selfNick: this.selfNick,
      selfSeen: ref !== null,
      teamConflicts: this.teams.conflicts + [...anchorMasks.values()].filter(mask => mask === 3).length,
      unparsed: this.unparsed.slice(-20),
      startedAt: this.startedAt,
    };
  }
}

// Only group for display. Keep actual sorties intact for history and stats.
function summarizeVehicles(sorties) {
  const groups = new Map();
  for (const s of sorties) {
    if (!s.vehicle) continue;
    const previous = groups.get(s.vehicle);
    groups.delete(s.vehicle);
    groups.set(s.vehicle, {
      ...s, class: classify(s.vehicle), label: displayName(s.vehicle),
      kills: (previous?.kills || 0) + s.kills,
    });
  }
  return [...groups.values()];
}

module.exports = { BattleState, ParityUnionFind };
