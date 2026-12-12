'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, Notification, dialog, nativeImage } = require('electron');

const { WtClient } = require('./wt-client');
const { BattleState } = require('./battle-state');
const { Settings } = require('./settings');
const { Db, windowStart } = require('./db');
const { classifyResult } = require('./battle-result');
const { classify, displayName } = require('./vehicle-class');
const locale = require('./locale');
const { createTray } = require('./tray');
const rules = require('./window-rules');
const { Account } = require('./account');
const { Friends } = require('./friends');
const { Avatars } = require('./avatars');
const { Sync, battlePayload } = require('./sync');
const { HistoryPull } = require('./history-pull');
const { Restore } = require('./restore');
const { GuestNotice, COUNTDOWN_SEC } = require('./guest-notice');
const links = require('./links');
const { loadWindowIcon } = require('./icon-paths');
const config = require('./config');

// Схему адресов аватарок объявляем до готовности приложения — позже окно её
// уже не увидит.
Avatars.registerScheme();

/** Дополняет строки статистики классом техники — renderer сам его не знает. */
const withVehicleClass = (rows) =>
  rows.map((r) => ({ ...r, class: classify(r.vehicle), label: displayName(r.vehicle) }));

const MOCK = process.argv.includes('--mock');

let settings;
let account;
let friends;
let avatars;
let sync;
/** @type {HistoryPull} история аккаунта с сервера */
let historyPull;
/** @type {Restore|null} открытый список резервных копий */
let restore = null;
/** @type {GuestNotice} */
let guestNotice;
let db;
const windowPolicy = require('./window-policy');
let mainWindow = null;
let tray = null;
// Крестик по умолчанию прячет окно в трей, поэтому нужен отдельный признак
// настоящего выхода: иначе приложение нельзя было бы закрыть вообще.
let quitting = false;
let client = null;
let battle = null;
const { tabView } = require('./tab-view');
const { monitor } = require('./scoreboard');
const tabExe = path.join(process.resourcesPath, 'SightlineTab.exe');
let tabReader = null;
let tabRows = [];
let tabStatus = '';
let tabEnabled = false;

function stopTab() {
  if (tabReader) tabReader.stop();
  tabReader = null;
  tabRows = [];
  tabStatus = '';
}

function updateTab() {
  if (!tabEnabled || MOCK || process.platform !== 'win32' || status.status !== 'battle') {
    stopTab();
    return;
  }
  if (tabReader) return;
  tabReader = monitor(tabExe, (state,rows) => {
    tabStatus = state;
    if (rows) {
      const observedAt=battle.snapshot().clock;
      tabRows=rows.map(row=>({...row,observedAt}));
    }
    schedulePush();
  });
}

function visibleBattle() {
  return tabView(battle.snapshot(),tabRows,tabStatus,battle.chatNames);
}
// Пока игра не найдена, статус — «Игра не запущена», и добавить к нему нечего.
// Приписка вроде «Запуск…» обещала бы, что программа сейчас запустит игру, —
// она этого не делает и делать не будет.
let status = { status: 'offline', detail: '' };
let pushScheduled = false;

// Границы текущего боя и защита от двойной записи: бой заканчивается либо
// выходом в ангар, либо стартом следующего — оба пути ведут сюда.
let battleStartedAt = null;
// id записи текущего боя в базе. Пока бой не сменился, повторные сохранения
// обновляют эту запись, а не создают новую — иначе один бой попадал в базу
// несколько раз и раздувал статистику.
let battleRowId = null;
// Последний исход из mission.json. Пока бой идёт там 'running', результат
// появляется в конце — держим его до момента записи боя.
let battleResult = 'unknown';
// Причина, по которой данные текущего боя считаются неполными. Пока она есть,
// бой пишется отменённым и в статистику не идёт. Сбрасывается вместе с боем.
let battleCancelReason = null;

// В какой сессии входа началась запись текущего боя (sync.recording()).
// Снимается на НАЧАЛЕ боя, а не на конце: бой, начатый без входа, остаётся
// гостевым, даже если человек вошёл в аккаунт до его окончания, — иначе
// «войти на последней минуте» стало бы способом отправить бой, записанный
// неизвестно кем и как. null — бой ещё не начался.
let battleRecording = null;

/** Запомнить сессию на начале боя, если ещё не запомнили. */
function noteBattleStart() {
  if (!battleRecording && sync) battleRecording = sync.recording();
}

/**
 * Помечает текущий бой неполным. Причин две, и обе дают одно состояние:
 * потеря связи с нашим сервером во время боя (её выставит слой синхронизации,
 * когда он появится) и пропуск строк в кил-фиде игры.
 * Первая причина побеждает: перезаписывать её более поздней незачем.
 */
function cancelBattle(reason) {
  if (battleCancelReason || !reason) return;
  battleCancelReason = reason;
  const dict = locale.dictionary(settings.get('uiLang'));
  send('app:error', dict[`cancel.${reason}`] || reason);
  schedulePush();
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** Снапшот шлём не чаще раза в 250 мс — кил-фид приходит пачками. */
function schedulePush() {
  if (pushScheduled) return;
  pushScheduled = true;
  setTimeout(() => {
    pushScheduled = false;
    send('battle:update', { ...visibleBattle(), ...status });
  }, 250);
}

/** Записывает текущий бой в базу, если в нём есть что записывать. */
/**
 * @param {object} [opts]
 * @param {boolean} [opts.final] - бой точно закончился, можно отправлять
 */
function persistBattle({ final = false } = {}) {
  if (!battle?.canRecord()) return;
  const snapshot = battle.snapshot({ includeChatOnly: false });
  if (!snapshot.players.length) return;

  const opts = {
    startedAt: battleStartedAt || Date.now(),
    endedAt: Date.now(),
    result: battleResult,
    cancelReason: battleCancelReason,
    guest: sync.isGuest(battleRecording),
  };
  try {
    battleRowId =
      battleRowId === null
        ? db.saveBattle(snapshot, opts)
        : db.updateBattle(battleRowId, snapshot, opts);
    send('db:changed');

    // На сервер бой уходит только когда он кончился: пока идёт, состав и счёт
    // ещё меняются, и отправлять промежуточные версии значит слать одно и то
    // же по десять раз. Ключ очереди — локальный id, поэтому повторный вызов
    // заменяет запись, а не добавляет вторую.
    // Гостевой бой sync не примет сам — проверка там, а не здесь, чтобы её
    // нельзя было обойти другим вызывающим.
    if (final) sync.enqueue(battleRowId, battlePayload(snapshot, opts), battleRecording);
  } catch (e) {
    // Единственная строка, которую собирает main: словарь берём тот же, что
    // и рендерер, иначе ошибка приходила бы на чужом языке.
    const dict = locale.dictionary(settings.get('uiLang'));
    const template = dict['error.saveBattle'] || 'Failed to record the battle: {message}';
    send('app:error', template.replace('{message}', e.message));
  }
}

// Границы масштаба: ниже 1 текст становится нечитаемым, выше 2 интерфейс
// перестаёт помещаться в окно.
const uiScale = () => Math.min(2, Math.max(1, Number(settings.get('uiScale')) || 1));

/** Язык, словарь и список доступных языков — одним куском для рендерера. */
function currentLocale() {
  const lang = locale.normalize(settings.get('uiLang'));
  return { lang, dict: locale.dictionary(lang), languages: locale.available() };
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.hidden] - создать окно, но не показывать
 */
let windowIconCache = null;
/** Значок окна и уведомлений. Читается один раз. */
function windowIcon() {
  if (!windowIconCache) windowIconCache = loadWindowIcon(nativeImage, app.getAppPath());
  return windowIconCache;
}

function createWindow({ hidden = false } = {}) {
  // A synchronous game status can call showWindow() before startup finishes.
  // Keep the original webContents as the sole trusted IPC sender.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!hidden) showWindow();
    return;
  }
  const bounds = settings.get('mainBounds') || {};
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 560,
    title: 'Sightline',
    // Без этого в заголовке окна и на панели задач висит логотип Electron.
    // Путь — от корня приложения, а не от этого файла, и с запасным знаком
    // на случай, если файл не прочитался: см. icon-paths.js.
    icon: windowIcon(),
    backgroundColor: '#12151a',
    // Окно создаётся скрытым и показывается по ready-to-show. Иначе при тихом
    // старте с системой оно успевало моргнуть на экране, а при обычном —
    // показывало пустой прямоугольник, пока грузится страница.
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });

  mainWindow.once('ready-to-show', () => {
    if (!hidden) mainWindow.show();
  });
  mainWindow.removeMenu();
  windowPolicy.restrictWindow(mainWindow.webContents);
  mainWindow.loadFile(windowPolicy.page);
  mainWindow.setAlwaysOnTop(!!settings.get('alwaysOnTop'));

  // Масштаб переживает перезагрузку страницы только если ставить его каждый
  // раз заново: Electron сбрасывает его на 1 при новой загрузке документа.
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.setZoomFactor(uiScale());
    // База оказалась испорчена и была отложена (db.js, open). Говорим об этом
    // человеку словами и с путём к файлу: пустая история без объяснения
    // выглядит как «программа всё потеряла», а файл с данными лежит рядом.
    if (db?.recovery) {
      const dict = locale.dictionary(settings.get('uiLang'));
      const template =
        dict['db.recovered'] || 'The battle database was damaged and has been set aside: {file}';
      send(
        'app:error',
        template
          .replace('{file}', db.recovery.corruptFile)
          .replace('{battles}', String(db.recovery.salvaged?.battles ?? 0))
      );
    }
  });

  const saveBounds = () => {
    if (mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    settings.set('mainBounds', mainWindow.getBounds());
  };
  mainWindow.on('resized', saveBounds);
  mainWindow.on('moved', saveBounds);

  mainWindow.on('close', (e) => {
    if (quitting || rules.onWindowClose(settings.data) === 'quit') return;
    e.preventDefault();
    saveBounds();
    mainWindow.hide();
    warnAboutTrayOnce();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * Один раз объясняем, что программа не закрылась, а свернулась. Без этого
 * человек нажимает крестик, видит, что окна нет, и считает, что вышел.
 */
function warnAboutTrayOnce() {
  if (!rules.shouldWarnAboutTray(settings.data)) return;
  settings.set('trayNoticeShown', true);
  if (!Notification.isSupported()) return;
  const dict = locale.dictionary(settings.get('uiLang'));
  new Notification({
    title: 'Sightline',
    // Явно, а не «возьмёт сама»: без значка Windows берёт его у ярлыка с тем
    // же AppUserModelId, а при запуске не из установленной копии такого
    // ярлыка нет — и в уведомлении оказывается стандартное окошко.
    icon: windowIcon(),
    body: dict['tray.stillRunning'] || 'The app is still running in the tray.',
  }).show();
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setupTray() {
  const dict = () => locale.dictionary(settings.get('uiLang'));
  tray = createTray({
    t: (key) => dict()[key] || key,
    onShow: showWindow,
    onSettings: () => {
      showWindow();
      send('app:openTab', 'settings');
    },
    onQuit: () => {
      quitting = true;
      app.quit();
    },
  });
}

/** Автозапуск с системой: тихо, сразу в трей. */
function applyLaunchWithSystem() {
  // В режиме разработки трогать автозапуск нельзя — в реестр попал бы путь до
  // electron.exe из node_modules.
  if (!app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: !!settings.get('launchWithSystem'),
    args: ['--tray'],
  });
}

const hideOnExit = new rules.HideDelay({
  hide: () => {
    // За время ожидания человек мог выключить настройку — тогда не прячем.
    if (!settings.get('hideOnGameExit')) return;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  },
});

function startClient() {
  battle = new BattleState(settings.get('selfNick'));
  client = new WtClient({ mock: MOCK });

  client.on('status', (s) => {
    // Ушли в ангар — бой закончился, самое время его записать и отправить.
    if (s.status !== 'battle') persistBattle({ final: true });

    // Живой обмен идёт только в бою: в ангаре делиться нечем, а держать
    // запись о себе означало бы показывать соседям бой, которого уже нет.
    if (s.status === 'battle') noteBattleStart();
    if (s.status === 'battle') startLive();
    else stopLive();

    // Игра поднялась или закрылась — окно реагирует по настройкам. Отдельного
    // слежения за процессом игры не нужно: статус клиента и есть ответ на
    // вопрос «запущена ли игра». Подробности — в window-rules.js.
    const action = rules.onGameStatus(status.status, s.status, settings.data);
    if (action === 'show') showWindow();
    // Прячем не сразу, а через HideDelay: вернулась игра за время ожидания —
    // значит, это была загрузка карты, а не выход из игры.
    hideOnExit.apply(action, s.status);

    status = s;
    updateTab();
    if (tray) {
      const dict = locale.dictionary(settings.get('uiLang'));
      tray.setStatus(dict[`status.${s.status}`] || s.status);
    }
    schedulePush();
  });

  client.on('mission', (mission) => {
    battle.observeMission(mission);
    // 'running' — бой идёт; результат появляется в конце и держится до записи.
    const parsed = classifyResult(mission.status);
    if (parsed === 'win' || parsed === 'loss') battleResult = parsed;
  });

  client.on('reset', () => {
    // Начался следующий бой — значит предыдущий кончился окончательно, даже
    // если в ангар между ними мы не заходили. Без final: true бой, за которым
    // сразу пошёл новый, никогда бы не уехал на сервер.
    persistBattle({ final: true });
    battle.reset();
    stopTab();
    updateTab();
    if (peersTimer) clearTimeout(peersTimer);
    peersTimer = null;
    // Состав нового боя другой: спрашивать про него надо заново.
    peersAsked = new Set();
    peersFound = new Set();
    // И запись о живом бое тоже: у нового боя другой состав, и старая мешала
    // бы соседям находить друг друга.
    liveActive = false;
    battleStartedAt = Date.now();
    battleRowId = null; // следующий бой — новая запись
    battleRecording = null;
    noteBattleStart();
    battleResult = 'unknown';
    battleCancelReason = null;
    schedulePush();
  });

  // Часть строк кил-фида до нас не дошла — считать по этим данным КДА нельзя.
  client.on('dataGap', () => cancelBattle('feedGap'));

  client.on('damage', (entry) => {
    noteBattleStart();
    battle.ingest(entry);
    schedulePush();
    schedulePeers();
  });

  client.on('chat', (entry) => {
    const before=battle.chatNames.size;
    if (battle.ingestChat(entry) || (tabRows.length && battle.chatNames.size!==before)) schedulePush();
  });

  client.on('error', (err) => {
    status = { status: 'offline', detail: err.message };
    schedulePush();
  });

  client.start();
}

/**
 * Друзья: список, присутствие и отряд.
 *
 * Список нужен разбору боя, а не только окну: отряд из программы — это якорь
 * для графа команд. Поэтому он живёт в main и обновляется независимо от того,
 * открыто ли окно друзей.
 */
// Кто из участников текущего боя пользуется программой.
//
// Спрашиваем не на каждое событие, а когда состав ПОПОЛНИЛСЯ: в начале боя
// ники прибывают пачками, и запрос на каждого означал бы полсотни обращений
// за минуту ради одного и того же ответа.
let peersAsked = new Set();
let peersFound = new Set();
let peersTimer = null;

// --- Живой обмен во время боя (этап 12) ------------------------------------
//
// Кил-фид у всех в бою одинаковый, различается только якорь: каждый клиент
// знает лишь то, в какой команде он сам. Второй пользователь в том же бою даёт
// вторую точку отсчёта, и висящая группа определяется сразу, а не через
// полторы минуты.
//
// Пять секунд — по решению владельца. Чаще незачем: команды важны в первые
// полторы минуты, а не мгновенно. В ангаре обмена нет вовсе.
const LIVE_MS = 5_000;
let liveTimer = null;
let liveActive = false;
const { battleRequest } = require('./battle-request');
const liveRequest = battleRequest();
const peerRequest = battleRequest();

function startLive() {
  if (liveTimer || !account.isSignedIn) return;
  liveTimer = setInterval(pushLive, LIVE_MS);
  pushLive();
}

function stopLive() {
  liveRequest.invalidate();
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
  if (!liveActive) return;
  liveActive = false;
  // Убираем запись сразу, а не ждём, пока она протухнет: иначе сосед ещё
  // несколько минут видел бы «в бою есть второй» после того, как второй вышел.
  account.request('/battles/live/leave', { method: 'POST', body: {}, auth: true }).catch(() => {});
}

async function pushLive() {
  if (!account.isSignedIn || status.status !== 'battle' || !battle.canRecord()) return;
  const snap = battle.snapshot({ includeChatOnly: false });
  if (!snap.players.length) return;

  try {
    const current = liveRequest.begin(account, battle);
    const answer = await account.request('/battles/live', {
      method: 'POST',
      body: {
        nicks: snap.players.map((p) => p.nick),
        // Мой якорь: кого я уже определил. Это и есть то, что помогает соседу.
        allies: snap.players.filter((p) => p.team === 'ally').map((p) => p.nick),
        enemies: snap.players.filter((p) => p.team === 'enemy').map((p) => p.nick),
        // Строки уходят, но обратно пока не применяются — см. ниже.
        lines: [],
      },
      auth: true,
    });
    if (!current() || status.status !== 'battle') return;
    liveActive = true;

    // Чужой якорь вливаем в граф. Стороны сосед не переворачивал и не мог:
    // свою знает только он сам. Разбирается граф — см. applyPeerAnchor.
    if (answer?.allies?.length || answer?.enemies?.length) {
      battle.applyPeerAnchor(answer);
      schedulePush();
    }

    // ЧЕГО ЗДЕСЬ ПОКА НЕТ И ПОЧЕМУ. Чужие строки кил-фида сервер уже отдаёт, но
    // вливать их в разбор нельзя без защиты от двойного счёта: одно и то же
    // событие видят оба клиента, а различить «он убил его дважды» и «одна и та
    // же строка от двоих» по тексту невозможно — время игра держит отдельно от
    // текста. Посчитать фраг дважды хуже, чем не дозаполнить пропуск.
  } catch {
    // Сервера нет — обмена нет. Разбор боя от этого не страдает: он работает
    // на своих данных и без сети вообще.
  }
}

function schedulePeers() {
  if (!account.isSignedIn || peersTimer || !battle.canRecord()) return;
  const current = peerRequest.begin(account, battle);
  peersTimer = setTimeout(async () => {
    peersTimer = null;
    if (!current() || !battle.canRecord()) return;
    const nicks = battle.snapshot({ includeChatOnly: false }).players.map((p) => p.nick);
    const fresh = nicks.filter((n) => !peersAsked.has(n));
    if (!fresh.length) return;
    for (const n of nicks) peersAsked.add(n);

    try {
      // Спрашиваем про весь состав, а не только про новых: ответ про старых
      // мог измениться — человек мог заявить свой ник только что.
      const { users } = await account.request('/battles/peers', {
        method: 'POST',
        body: { nicks },
        auth: true,
      });
      if (!current()) return;
      peersFound = new Set(users || []);
      battle.setKnownPlayers({
        squad: friends.squadNicks(),
        friends: friends.friendNicks(),
        users: [...peersFound],
      });
      schedulePush();
    } catch {
      // Нет сети или сервер отказал — подчёркивания просто не будет.
      // Разбор боя от этого не зависит вообще.
    }
  }, 3000);
}

/**
 * Применяет настройку к окну и системе.
 *
 * Отдельной функцией, потому что теперь у настройки два источника: человек
 * нажал в окне и настройка приехала с сервера. Раньше применение жило внутри
 * обработчиков IPC, и приехавшее с сервера значение записалось бы в файл, не
 * включив ничего.
 */
function applySetting(key) {
  if (key === 'uiScale' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(uiScale());
  }
  if (key === 'alwaysOnTop' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(!!settings.get('alwaysOnTop'));
  }
  if (key === 'launchWithSystem') applyLaunchWithSystem();
  if (key === 'selfNick' && battle) {
    battle.setSelfNick(settings.get('selfNick'));
    schedulePush();
  }
  if (key === 'uiLang') {
    send('app:localeChanged', currentLocale());
    if (tray) tray.refresh();
  }
}

/** Отправка настроек: не чаще раза в две секунды и только когда есть вход. */
let settingsTimer = null;
let settingsDirty = false;

function scheduleSettingsSync() {
  settingsDirty = true;
  if (settingsTimer) return;
  settingsTimer = setTimeout(() => {
    settingsTimer = null;
    syncSettings();
  }, 2000);
}

async function syncSettings() {
  if (!account.isSignedIn) return;
  settingsDirty = false;
  try {
    const answer = await account.syncSettings(settings.syncPayload());
    const применились = settings.applyRemote(answer?.items);
    for (const key of применились) applySetting(key);
    if (применились.length) {
      send('settings:changed', { keys: применились, locale: currentLocale() });
    }
  } catch {
    // Сервера нет — работаем на своих. Настройки применяются мгновенно и без
    // сети; несделанная отправка не должна ничего ломать и ни о чём
    // сообщать. Отправим при следующей правке или при следующем входе.
    settingsDirty = true;
  }
}

function startFriends() {
  friends.onChange = (state) => {
    battle.setKnownPlayers({ squad: friends.squadNicks(), friends: friends.friendNicks() });
    send('friends:update', state);
    schedulePush();
  };

  // Пришло приглашение — окно должно показаться человеку, даже если программа
  // свёрнута в трей. Иначе приглашение протухнет за минуту, и позвавший решит,
  // что его игнорируют.
  friends.onInvites = (invites) => {
    send('friends:invites', invites);
    if (invites.length && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  };

  friends.start(() => {
    const snap = battle.snapshot();
    const me = battle.canRecord() && snap.players.find((p) => p.isSelf);
    return {
      // «Не в сети» не отправляем никогда — см. friends.js. Пока программа
      // работает, человек как минимум в ангаре.
      status: status.status === 'battle' && battle.canRecord() ? 'battle' : 'hangar',
      kills: me?.kills || 0,
      deaths: me?.deaths || 0,
      assists: me?.assists || 0,
    };
  });
}

// Второй запуск не поднимает вторую копию: две копии писали бы в одну базу.
// Вместо этого показываем окно уже работающей.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
}

app.whenReady().then(() => {
  // Windows связывает окно с приложением по этому идентификатору. Без него
  // панель задач считает программу «каким-то Electron» и рисует его логотип
  // вместо нашего — независимо от того, какая иконка задана окну. Значение
  // обязано совпадать с appId из package.json, иначе установленная программа
  // и запущенная из исходников окажутся для системы разными приложениями.
  if (process.platform === 'win32') app.setAppUserModelId('ru.feelyamon.sightline');

  settings = new Settings(app.getPath('userData'));
  tabEnabled = settings.get('readTab') === true || process.argv.includes('--read-tab');
  db = new Db(app.getPath('userData'));
  account = new Account(app.getPath('userData'));
  guestNotice = new GuestNotice(account.isSignedIn);
  friends = new Friends(account, settings);
  // Состояние связи с сервером идёт в шапку отдельным индикатором. Раньше
  // такие сообщения попадали в строку игры и затирали «В бою» — во время боя
  // человек терял из виду ровно то, ради чего программа открыта.
  account.onServerState = (info) => send('server:status', info);
  avatars = new Avatars(app.getPath('userData'));
  avatars.install();
  sync = new Sync(app.getPath('userData'), account, db);
  // Отметка доверия поменялась — список боёв надо перерисовать, иначе галочка
  // появится только после переключения вкладки.
  sync.onTrustChanged = () => send('db:changed');
  // История аккаунта с сервера (с 1.0.4): после входа, по кнопке во вкладке
  // «Бои» и при запуске, если вход сохранён. См. history-pull.js.
  historyPull = new HistoryPull(account, db);
  historyPull.onChanged = () => send('db:changed');
  // Любой выход из аккаунта обнуляет очередь отправки и снова взводит
  // предупреждение о гостевом режиме (guest-notice.js). Подтягивание истории
  // обрывается; уже пришедшие бои остаются — это история на этой машине.
  account.onSignedOut = () => {
    liveRequest.invalidate();
    peerRequest.invalidate();
    liveActive = false;
    if (peersTimer) clearTimeout(peersTimer);
    peersTimer = null;
    peersAsked.clear();
    peersFound.clear();
    sync.endSession();
    historyPull.signedOut();
    guestNotice.signedOut();
    send('account:signedOut');
  };
  sync.start();
  pullHistory();
  // Настройка поменялась в окне — уедет в учётную запись. Применение при этом
  // мгновенное и не ждёт сети: программа обязана слушаться сразу.
  settings.onChanged = () => scheduleSettingsSync();
  // Сообщения о проблемах, не ушедшие раньше. Пробуем при старте и дальше раз
  // в минуту: сервер лежит ровно тогда, когда о нём хотят пожаловаться.
  flushReports();
  setInterval(flushReports, REPORTS_RETRY_MS);
  // При старте забираем то, что могло измениться на другой машине.
  syncSettings();
  db.startSession(); // «бои с запуска» считаются от старта приложения
  startClient();
  startFriends();
  setupTray();
  applyLaunchWithSystem();

  // Запуск с системой — тихий: окно готовится, но не показывается, чтобы не
  // выпрыгивать поверх рабочего стола при каждом входе в Windows.
  createWindow({ hidden: process.argv.includes('--tray') });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  stopTab();
  persistBattle();
  // Временные папки с подготовленными копиями — мусор, если окно их не
  // закрыло само.
  if (restore) restore.close();
  if (client) client.stop();
  if (db) db.close();
  if (tray) tray.destroy();
});

// Закрытое окно больше не означает выход: программа живёт в трее, пока её не
// закроют оттуда явно. Выход по «window-all-closed» оставляем только для
// случая, когда сворачивание в трей выключено.
app.on('window-all-closed', () => {
  if (!settings || !settings.get('closeToTray')) app.quit();
});

// --- IPC ---------------------------------------------------------------

/**
 * Обёртка над ipcMain.handle: ловит ошибку обработчика, показывает её в окне
 * и пробрасывает дальше.
 *
 * Без этого любая ошибка в запросе к базе выглядела как зависание: обещание в
 * рендерере отклонялось, никто его не ловил, и вкладка просто переставала
 * обновляться — молча, без единого следа для пользователя.
 */
/**
 * Метка, по которой окно узнаёт свою же ошибку в чужой обёртке.
 *
 * ЗАЧЕМ ЭТО ВООБЩЕ НУЖНО. Через ipcMain.handle наружу переживает только текст:
 * Electron заворачивает исключение в собственную ошибку с сообщением вида
 * «Error invoking remote method 'x': Error: …», а свои поля выбрасывает. Из-за
 * этого проверки e.offline в окне не срабатывали ни разу за всё время, и
 * человек вместо «нет связи с сервером» читал строчку про remote method.
 *
 * Поэтому поля едут внутри текста, а preload собирает ошибку обратно.
 * Некрасиво, но альтернатива — возвращать объект вместо исключения из каждого
 * обработчика, то есть переписать способ сообщать об ошибках целиком.
 */
const ERR_MARK = 'SIGHTLINE_ERR:';

function handle(channel, fn) {
  ipcMain.handle(channel, async (...args) => {
    if (!windowPolicy.trustedSender(mainWindow, args[0])) throw new Error('Недопустимый источник команды');
    try {
      return await fn(...args);
    } catch (e) {
      // Имя канала — в журнал, не человеку. «account:chooseAvatar: доступ
      // запрещён» сообщает ему про внутренности программы и ничего про то,
      // что случилось.
      console.error(`${channel}: ${e.message}`);
      send('app:error', e.message);
      throw new Error(
        ERR_MARK +
          JSON.stringify({
            message: e.message,
            offline: !!e.offline,
            code: e.code,
            status: e.status,
            retryAfter: e.retryAfter,
          })
      );
    }
  });
}

// Ошибка, до которой не дотянулся ни один catch, не должна валить приложение
// целиком: пользователь в бою, и потерять запись боя из-за сбоя в постороннем
// месте — худший исход, чем потерпеть неисправность.
process.on('unhandledRejection', (reason) => {
  send('app:error', `Внутренняя ошибка: ${reason?.message || reason}`);
});
process.on('uncaughtException', (e) => {
  send('app:error', `Внутренняя ошибка: ${e.message}`);
});

handle('app:getState', () => ({
  ...visibleBattle(),
  ...status,
  mock: MOCK,
  alwaysOnTop: !!settings.get('alwaysOnTop'),
  uiScale: uiScale(),
  ...currentLocale(),
}));

handle('app:about', () => ({
  version: app.getVersion(),
  license: require('../../package.json').license,
  repo: repoUrl(),
  electron: process.versions.electron,
  node: process.versions.node,
  dbFile: db.stats().file,
}));

// Адрес репозитория берём из package.json, а не пишем второй раз строкой:
// разъехаться два места однажды разъедутся, и в окне окажется адрес, которого
// больше нет. Форма «git+https://…​.git» — та, что понимает npm; человеку
// показываем обычную ссылку.
function repoUrl() {
  const raw = require('../../package.json').repository?.url || '';
  const url = raw.replace(/^git\+/, '').replace(/\.git$/, '');
  return url.startsWith('https://') ? url : '';
}

handle('app:setLang', (_e, lang) => {
  settings.set('uiLang', locale.normalize(lang));
  if (tray) tray.refresh();
  return currentLocale();
});

// Галочки поведения окна: их немного и они однотипные, поэтому один обработчик
// на все вместо четырёх почти одинаковых.
const WINDOW_FLAGS = ['readTab', 'closeToTray', 'launchWithSystem', 'showOnGameStart', 'hideOnGameExit'];

handle('app:setWindowFlag', (_e, name, value) => {
  if (!WINDOW_FLAGS.includes(name)) throw new Error(`Неизвестная настройка: ${name}`);
  settings.set(name, !!value);
  if (name === 'readTab') { tabEnabled = !!value; updateTab(); schedulePush(); }
  if (name === 'launchWithSystem') applyLaunchWithSystem();
  return !!value;
});

handle('app:windowFlags', () =>
  Object.fromEntries(WINDOW_FLAGS.map((name) => [name, name === 'readTab' ? tabEnabled : !!settings.get(name)]))
);

handle('app:setUiScale', (_e, value) => {
  settings.set('uiScale', Number(value) || 1);
  const scale = uiScale();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setZoomFactor(scale);
  return scale;
});

handle('app:setNick', async (_e, nick) => {
  const clean = String(nick || '').trim();
  settings.set('selfNick', clean);
  battle.setSelfNick(clean);
  schedulePush();

  // Ник уходит на сервер, иначе друзья не узнают человека в бою: в списке он
  // под логином, а в кил-фиде — под игровым ником. Молча: если ник занят или
  // сервер недоступен, локально всё продолжает работать, а ругаться на это
  // прямо во время правки поля незачем.
  if (account.isSignedIn && clean) {
    try {
      await account.request('/auth/nick', { method: 'POST', body: { nick: clean }, auth: true });
    } catch (e) {
      console.error('не удалось заявить игровой ник:', e.message);
    }
  }
  return clean;
});

handle('account:chooseAvatar', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'PNG, JPEG', extensions: ['png', 'jpg', 'jpeg'] }],
  });
  if (canceled || !filePaths?.length) return null;

  const bytes = require('node:fs').readFileSync(filePaths[0]);
  // Мегабайт — столько принимает сервер. Отсекаем здесь, чтобы человек узнал
  // об этом сразу, а не после того, как файл уехал по сети.
  if (bytes.length > 1024 * 1024) throw new Error('картинка больше мегабайта');

  const type = /\.png$/i.test(filePaths[0]) ? 'image/png' : 'image/jpeg';
  const result = await account.request('/avatar', {
    method: 'POST',
    raw: bytes,
    contentType: type,
    auth: true,
  });
  await friends.refresh();
  return result;
});

handle('account:removeAvatar', async () => {
  const result = await account.request('/avatar', { method: 'DELETE', auth: true });
  await friends.refresh();
  return result;
});

// --- Сообщение о проблеме ------------------------------------------------

handle('support:reportPlayer', (_e, form = {}) =>
  // Жалоба на игрока едет тем же методом: разбирает её тот же человек тем же
  // списком, и заводить рядом второй путь значило бы писать админку дважды.
  account.request('/bugs', {
    method: 'POST',
    body: {
      kind: 'player',
      target_nick: String(form.nick || ''),
      message: String(form.message || ''),
      app_version: app.getVersion(),
      os_version: `${process.platform} ${require('node:os').release()}`,
    },
    auth: true,
  })
);

/**
 * Очередь неотправленных сообщений о проблемах.
 *
 * Сервер лежит ровно тогда, когда о нём хотят пожаловаться, — и терять в этот
 * момент написанный человеком текст нельзя: второй раз он его писать не станет,
 * и мы просто не узнаем о поломке.
 *
 * Файл рядом с очередью боёв, устройство то же и по той же причине: программу
 * могут закрыть в любой момент, и очередь в памяти пережила бы это ровно один
 * раз — никогда.
 */
const REPORTS_FILE = 'reports-outbox.json';
const REPORTS_RETRY_MS = 60_000;
// Потолок: если сервера нет неделю, очередь не должна расти без конца.
const REPORTS_MAX = 50;

function reportsPath() {
  return path.join(app.getPath('userData'), REPORTS_FILE);
}

function loadReports() {
  try {
    const raw = JSON.parse(require('node:fs').readFileSync(reportsPath(), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    // Файла нет или он испорчен — начинаем с пустой очереди. Ронять из-за
    // этого программу нельзя.
    return [];
  }
}

function saveReports(queue) {
  try {
    require('node:fs').writeFileSync(reportsPath(), JSON.stringify(queue, null, 2), 'utf8');
  } catch (e) {
    console.error('не удалось сохранить очередь сообщений:', e.message);
  }
}

/**
 * Добавляет к приложенному выбранные спорные бои.
 *
 * Номера, присланные окном, служат только фильтром: сами данные берутся из
 * базы тем же запросом, что рисует список. Присланное окном могло бы содержать
 * любой номер, в том числе чужого или обычного боя.
 */
function withDisputedBattles(form) {
  const ids = Array.isArray(form.battles) ? form.battles.map(Number) : [];
  if (!ids.length) return form.context || null;

  const выбранные = db
    .disputedBattles()
    .filter((b) => ids.includes(b.id))
    .map((b) => ({
      // Ключ на сервере — то, по чему администратор найдёт чужую запись о том
      // же бое и увидит, где именно разошлись.
      key: b.server_key,
      at: b.started_at,
      result: b.result,
      kda: [b.my_kills, b.my_deaths, b.my_assists],
      vehicles: b.my_vehicles,
      players: db.battleDetails(b.id)?.players || [],
    }));

  return { ...(form.context || {}), disputed: выбранные };
}

function reportBody(form) {
  return {
    message: String(form.message || ''),
    kind: form.kind || 'bug',
    tag: String(form.tag || 'other'),
    title: form.title ? String(form.title) : undefined,
    steps: form.steps ? String(form.steps) : undefined,
    // Приложенные сведения уходят только если человек их оставил. Отказался —
    // приходит пустое поле, а не тихо всё то же самое.
    // К жалобе на отметку расхождения прикладываются сами бои: время, состав и
    // счёт по каждому. Собираем их здесь, а не в окне: окно знает id, а
    // подробности лежат в базе, и таскать их через IPC ради этого незачем.
    //
    // Прикладываются ТОЛЬКО свои и только спорные — список берётся из того же
    // запроса, что и на экране, а не из присланных номеров. Присланное окном
    // могло бы содержать что угодно.
    context: withDisputedBattles(form),
    install_id: installId(),
    // Версии проставляем здесь, а не спрашиваем у человека: он их не знает и не
    // обязан, а без них половина сообщений неразбираема.
    app_version: app.getVersion(),
    os_version: `${process.platform} ${require('node:os').release()}`,
  };
}

/** Пробует отправить накопленное. Молча: это фон, а не действие человека. */
async function flushReports() {
  const queue = loadReports();
  if (!queue.length) return;

  const осталось = [];
  for (const body of queue) {
    try {
      await account.request('/bugs', { method: 'POST', body, auth: account.isSignedIn });
    } catch (e) {
      // Сервер отказал по существу (слишком длинно, лимит в сутки) — повторять
      // бессмысленно, отказ повторится. Нет связи — оставляем на потом.
      if (e.offline || (e.status && e.status >= 500)) осталось.push(body);
    }
  }
  saveReports(осталось);
}

handle('support:send', async (_e, form = {}) => {
  const body = reportBody(form);
  try {
    return await account.request('/bugs', {
      method: 'POST',
      body,
      // Вход необязателен: у кого не работает именно вход, тот иначе не сможет
      // пожаловаться ровно на это.
      auth: account.isSignedIn,
    });
  } catch (e) {
    // Отказ по существу человек должен увидеть сразу: длинный текст надо
    // сократить, а не откладывать до появления сети.
    if (!e.offline && !(e.status >= 500)) throw e;

    const queue = loadReports();
    queue.push(body);
    saveReports(queue.slice(-REPORTS_MAX));
    // Номера у отложенного нет и быть не может: его присваивает сервер.
    return { id: null, queued: true };
  }
});

handle('support:mine', () => account.request('/bugs/mine', { auth: true }));

handle('support:context', async () => ({
  appVersion: app.getVersion(),
  osVersion: `${process.platform} ${require('node:os').release()}`,
  // Железо и система. Прикладывается ТОЛЬКО к сообщению о проблеме и только
  // если человек оставил галочку — он видит перед отправкой всё до единого
  // значения. Постоянного сбора нет и не будет: это разбор поломки, а не
  // слежение за машиной.
  //
  // Зачем так подробно. «Программа тормозит», «окно чёрное», «не видит игру» —
  // три самых частых жалобы, и все три упираются в железо и драйверы. Без них
  // разбор превращается в переписку на неделю: сколько памяти, какая видеокарта,
  // какой драйвер. Один раз спросить у машины дешевле, чем пять раз у человека.
  system: await systemInfo(),
  signedIn: account.isSignedIn,
  login: account.state().login,
  lang: locale.normalize(settings.get('uiLang')),
  // Состояние игры на момент жалобы: половина сообщений про «не видит игру»
  // разбирается одной этой строкой.
  gameStatus: status.status,
  // Строки кил-фида, которые разобрать не удалось. Это самый полезный
  // приложенный материал: по ним чинится парсер, и присылать их иначе неоткуда.
  unparsed: battle ? battle.snapshot().unparsed.slice(-10) : [],
  // Анонимный идентификатор установки: по нему считается лимит сообщений в
  // сутки и отсекаются дубли. С человеком не связан и в разборе не виден.
  installId: installId(),
}));

/**
 * Идентификатор установки. Случайный, заводится один раз и живёт в настройках.
 *
 * Он не про человека и не про машину: по нему нельзя узнать ни того, ни
 * другого. Он нужен ровно для двух вещей — не дать одной установке засыпать
 * сервер сообщениями и склеить десять нажатий «отправить» в одно.
 */
/**
 * Названия видеокарт — человеческие, а не идентификаторы.
 *
 * app.getGPUInfo отдаёт vendorId и deviceId числами: «vendor 4098 · device
 * 29679». Формально это AMD, но прочитать это может только тот, кто помнит
 * таблицу PCI наизусть, — а сведения собираются как раз чтобы их читал
 * человек. В сообщении о проблеме «AMD Radeon RX 6650 XT» и «vendor 4098» —
 * это разница между «понятно, в чём дело» и перепиской на неделю.
 *
 * Поэтому на Windows спрашиваем систему напрямую. Запуск процесса здесь
 * оправдан: это разовое действие в момент открытия формы, а не опрос по
 * таймеру, от которого в своё время отказались в слежении за игрой.
 */
async function gpuNames() {
  if (process.platform === 'win32') {
    try {
      const { execFile } = require('node:child_process');
      const вывод = await new Promise((resolve, reject) => {
        const child = execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)|$($_.DriverVersion)" }',
          ],
          { windowsHide: true, timeout: 4000 },
          (err, stdout) => (err ? reject(err) : resolve(stdout))
        );
        child.on('error', reject);
      });

      const строки = вывод
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [name, driver] = l.split('|');
          return driver ? `${name} · драйвер ${driver}` : name;
        });
      if (строки.length) return строки;
    } catch {
      // Powershell выключен политикой, ответил не вовремя, его нет вовсе —
      // все три случая означают одно: спросим у Chromium ниже.
    }
  }

  // Запасной путь и для не-Windows. Chromium знает, чем рисует, и его строка
  // обычно содержит название модели.
  try {
    const info = await app.getGPUInfo('complete');
    const рендер = info?.auxAttributes?.glRenderer;
    if (рендер) return [String(рендер)];
  } catch {
    // Видеокарта не опозналась. Это само по себе полезная примета для
    // разбора, но ронять из-за неё форму нельзя.
  }
  return [];
}

/**
 * Сведения о машине для сообщения о проблеме.
 *
 * Собираются в момент открытия формы, не раньше: держать их наготове значило
 * бы собирать их всегда, а нужны они только тем, кто жалуется.
 */
async function systemInfo() {
  const os = require('node:os');
  const cpus = os.cpus() || [];
  const гб = (b) => Math.round((b / 1024 ** 3) * 10) / 10;

  const gpu = await gpuNames();

  const экраны = (() => {
    try {
      return require('electron').screen.getAllDisplays().map((d) => {
        const { width, height } = d.size;
        return `${width}×${height} @ ${d.scaleFactor}x`;
      });
    } catch {
      return [];
    }
  })();

  return {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: cpus[0]?.model?.trim() || '—',
    cores: cpus.length,
    ramTotalGb: гб(os.totalmem()),
    ramFreeGb: гб(os.freemem()),
    gpu,
    displays: экраны,
    // Масштаб интерфейса и «поверх всех» — половина жалоб на вёрстку про них.
    uiScale: uiScale(),
    // Сколько программа работает: «зависло через десять часов» и «зависло
    // сразу» — разные поломки.
    uptimeMin: Math.round(process.uptime() / 60),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  };
}

function installId() {
  let id = settings.get('installId');
  if (!id) {
    id = require('node:crypto').randomUUID();
    settings.set('installId', id);
  }
  return id;
}

handle('friends:state', () => friends.state());
handle('friends:refresh', () => friends.refresh());
handle('friends:search', (_e, query) => friends.search(String(query || '')));
handle('friends:request', (_e, login) => friends.act('request', String(login || '')));
handle('friends:accept', (_e, login) => friends.act('accept', String(login || '')));
handle('friends:remove', (_e, login) => friends.act('remove', String(login || '')));

handle('friends:addToSquad', (_e, login) => {
  friends.addToSquad(String(login || ''));
  friends.onChange(friends.state());
  return friends.state();
});
handle('friends:removeFromSquad', (_e, login) => {
  friends.removeFromSquad(String(login || ''));
  friends.onChange(friends.state());
  return friends.state();
});

// Приглашения в отряд. Позвать может только тот, кто уже друг, — это проверяет
// сервер, а не окно: спрятанная кнопка защитой не является.
handle('friends:invite', (_e, login) => friends.invite(String(login || '')));
handle('friends:acceptInvite', (_e, id) => friends.accept(Number(id)));
handle('friends:declineInvite', (_e, id) => friends.decline(Number(id)));

handle('app:setAlwaysOnTop', (_e, value) => {
  const on = !!value;
  settings.set('alwaysOnTop', on);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(on);
  return on;
});

handle('app:resetBattle', () => {
  battle.reset();
  stopTab();
  updateTab();
  battleStartedAt = Date.now();
  battleRowId = null;
  battleRecording = null;
  battleCancelReason = null;
  schedulePush();
});

handle('account:state', () => account.state());
handle('account:checkVersion', async () => {
  const version = await account.checkVersion();
  // Заодно подтягиваем роль: она лежит в сохранённой сессии и сама не
  // меняется, а права могли выдать уже после входа.
  if (!version || version.ok !== false) await account.refreshMe();
  return version;
});
handle('account:register', async (event, form) => {
  // Прогресс отдаём в то же окно, откуда пришёл запрос: считать приходится
  // секунды, и без полосы человек решит, что программа зависла.
  const state = await account.register(form || {}, (tried) => {
    if (!event.sender.isDestroyed()) event.sender.send('account:proofProgress', tried);
  });
  await afterSignIn();
  return state;
});
handle('account:signIn', async (_e, form) => {
  const state = await account.signIn(form || {});
  // Пароль принят, но нужен второй фактор — входа ещё нет, и делать то, что
  // делается после входа, рано.
  if (state.signedIn) await afterSignIn();
  return state;
});

// Второй фактор при входе. Токен шага держит главный процесс; окно присылает
// только то, что ввёл человек.
handle('account:totpSignIn', async (_e, form = {}) => {
  const state = await account.signInTotp({ code: String(form.code || '') });
  await afterSignIn();
  return state;
});
handle('account:totpSetupForced', () => account.totpSetupForced());
handle('account:totpConfirmForced', async (_e, form = {}) => {
  const result = await account.totpConfirmForced({ code: String(form.code || '') });
  await afterSignIn();
  return result;
});
handle('account:totpCancel', () => account.cancelPending());
handle('account:saveBackupCodes', async (_e, codes) => {
  // Как и код восстановления — диалогом: человек должен знать, где лежат
  // его запасные ключи.
  const list = (Array.isArray(codes) ? codes : []).map(String).filter(Boolean);
  if (!list.length) return null;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    defaultPath: 'sightline-backup-codes.txt',
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (canceled || !filePath) return null;
  const dict = locale.dictionary(settings.get('uiLang'));
  const title = dict['backup.title'] || 'backup codes';
  const lead = dict['backup.lead'] || '';
  require('node:fs').writeFileSync(
    filePath,
    `Sightline — ${title}\n\n${list.join('\n')}\n\n${lead}\n`,
    'utf8'
  );
  return filePath;
});

/**
 * Что делается сразу после входа: заявить игровой ник и подтянуть друзей.
 *
 * Ник заявляем именно здесь, а не только при его правке: человек мог вписать
 * его до того, как завёл аккаунт, — и тогда на сервере ника нет, а друзья не
 * узнают его в бою.
 */
async function afterSignIn() {
  const nick = settings.get('selfNick');
  if (nick) {
    try {
      await account.request('/auth/nick', { method: 'POST', body: { nick }, auth: true });
    } catch (e) {
      console.error('не удалось заявить игровой ник:', e.message);
    }
  }
  await friends.refresh();
  // Настройки: гостевые поднимаются в аккаунт как есть, а то, что человек
  // менял на другой машине и что свежее, приезжает сюда. Настройки — не
  // статистика, подделывать в них нечего, и запрет на загрузку накопленной до
  // регистрации истории сюда не относится.
  await syncSettings();
  // Новая сессия отправки. Очередь при этом ОБНУЛЯЕТСЯ, а не разбирается:
  // бои, записанные до входа, на сервер не едут никогда — ни гостевые, ни
  // остатки прошлой сессии. Отправляться будут только бои, начатые с этой
  // минуты, и по одному. Подробности — в шапке sync.js.
  sync.beginSession();
  guestNotice.signedIn();
  sync.start();
  // История аккаунта: сначала показываем то, что уже есть на этой машине от
  // этого аккаунта (или прячем чужое), потом подтягиваем недостающее.
  historyPull.signedIn();
  pullHistory();
}

/**
 * Подтянуть историю аккаунта в фоне. Ошибка не показывается: сети может не
 * быть, а локальная история от этого не страдает. Кнопка «Обновить с сервера»
 * зовёт history:pull и ошибку видит.
 */
function pullHistory() {
  if (!account.isSignedIn) return;
  historyPull.pull().catch((e) => console.error('история с сервера не подтянулась:', e.message));
}
handle('account:saveRecoveryCode', async (_e, code) => {
  // Диалог сохранения, а не тихая запись в заранее выбранную папку: человек
  // должен знать, где лежит единственный ключ от его аккаунта.
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    defaultPath: 'sightline-recovery-code.txt',
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (canceled || !filePath) return null;
  const dict = locale.dictionary(settings.get('uiLang'));
  const title = dict['code.title'] || 'recovery code';
  const lead = dict['code.lead'] || '';
  require('node:fs').writeFileSync(filePath, `Sightline — ${title}\n\n${code}\n\n${lead}\n`, 'utf8');
  return filePath;
});

handle('app:openExternal', (_e, page) => {
  // Только свои страницы и только из белого списка: передавать в браузер
  // произвольный адрес из окна — способ открыть что угодно чужими руками.
  // Список страниц и проверка адресов — в links.js.
  if (page !== 'repo') return shell.openExternal(links.externalUrl(page));

  // Репозиторий живёт на чужом хосте, поэтому идёт отдельной веткой, а не
  // подклеивается к адресу сайта. Проверяем то же, что и у адреса обновления:
  // https и заранее известный хост.
  if (page === 'repo') {
    const raw = repoUrl();
    if (!raw) throw new Error('адрес репозитория не задан');
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') {
      throw new Error('адрес репозитория не с github.com');
    }
    return shell.openExternal(url.href);
  }

  throw new Error('неизвестная страница');
});

handle('account:openDownload', () => {
  // Адрес приходит с сервера, поэтому проверяем его тут, а не доверяем на
  // слово: подменённый ответ не должен уметь открыть человеку что угодно.
  const raw = account.version?.downloadUrl || config.site;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.hostname !== config.host) {
    throw new Error('адрес обновления не с нашего сайта');
  }
  return shell.openExternal(url.href);
});

// Задать пароль после админского сброса. Без входа: войти человек как раз и
// не может — подходящего пароля не существует, а сессии закрыты. Единственный
// ключ здесь — код восстановления, который у него есть с регистрации.
handle('account:forcedPassword', async (_e, form = {}) => {
  const result = await account.forcedPassword({
    login: String(form.login || ''),
    recoveryCode: String(form.recoveryCode || ''),
    newPassword: String(form.newPassword || ''),
  });
  // Сервис сразу выдал сессию — это такой же вход, как по паролю, и после
  // него нужно всё то же: новая сессия отправки боёв, ник, друзья.
  if (account.isSignedIn) await afterSignIn();
  return result;
});

// Показать ли предупреждение о гостевом режиме. Решение и счёт показов — в
// guest-notice.js; окну отдаётся ещё и длительность отсчёта, чтобы она жила
// в одном месте.
handle('account:guestNotice', () => ({
  show: guestNotice.take(account.isSignedIn),
  seconds: COUNTDOWN_SEC,
}));

handle('account:me', () => account.request('/auth/me', { auth: true }));

handle('account:notifications', () => account.request('/notifications', { auth: true }));

// Публичные профили. Оба метода требуют входа: поиск по чужим никам не стоит
// открывать всему интернету, и сервер это тоже проверяет.
handle('profile:search', (_e, q) =>
  account.request(`/profile/search?q=${encodeURIComponent(String(q || ''))}`, { auth: true })
);
handle('profile:get', (_e, who) =>
  account.request(`/profile?who=${encodeURIComponent(String(who || ''))}`, { auth: true })
);
handle('account:readNotifications', (_e, id) =>
  account.request('/notifications/read', { method: 'POST', body: { id: id ?? null }, auth: true })
);

handle('account:signOut', async () => {
  const state = await account.signOut();
  // Список друзей чужой памяти не оставляет: вышел — и в окне пусто.
  await friends.refresh();
  return state;
});

handle('account:changePassword', (_e, form = {}) => account.changePassword(form));

handle('account:logoutAll', async () => {
  const state = await account.logoutAll();
  await friends.refresh();
  return state;
});

handle('db:counters', () => db.counters());
handle('db:stats', () => db.stats());
handle('db:recentBattles', (_e, limit) => db.recentBattles(limit));

handle('db:searchBattles', (_e, opts = {}) => {
  // Календарные окна («за неделю») считаем здесь — renderer шлёт либо готовый
  // диапазон дат, либо имя периода, но не занимается арифметикой сам.
  const from = opts.from || (opts.period ? windowStart(opts.period) : 0);
  return db.searchBattles({ ...opts, from, selfNick: settings.get('selfNick') });
});

handle('db:topPlayers', (_e, opts = {}) => {
  // «Часто попадался за месяц» — окно считаем здесь, чтобы renderer не знал
  // про календарную арифметику.
  const since = opts.period ? windowStart(opts.period) : 0;
  return db.topPlayers({ ...opts, since, excludeNick: settings.get('selfNick') });
});

handle('db:playerCard', (_e, nick) => db.playerCard(nick));
handle('db:dossier', (_e, nicks) => db.dossier(nicks, settings.get('selfNick')));
handle('db:myVehicles', (_e, opts = {}) =>
  withVehicleClass(
    db.myVehicles(settings.get('selfNick'), { since: opts.period ? windowStart(opts.period) : 0 })
  )
);
handle('db:enemyVehicles', (_e, opts = {}) =>
  withVehicleClass(db.enemyVehicles({ since: opts.period ? windowStart(opts.period) : 0 }))
);
handle('db:winrate', (_e, opts = {}) =>
  db.winrate({ since: opts.period ? windowStart(opts.period) : 0 })
);
handle('db:activityByHour', (_e, opts = {}) =>
  db.activityByHour({ from: opts.period ? windowStart(opts.period) : 0 })
);
handle('db:dailyStats', (_e, opts = {}) =>
  db.dailyStats({ from: opts.period ? windowStart(opts.period) : 0 })
);
handle('db:streaks', (_e, opts = {}) => db.streaks(opts));
// Свои спорные бои — для жалобы «ложное обвинение». Только свои и только
// спорные: приложить чужой бой нельзя в принципе.
handle('db:disputedBattles', () => db.disputedBattles());

handle('db:setNote', (_e, nick, note) => db.setNote(nick, note));
handle('db:battleDetails', (_e, id) => db.battleDetails(id));
handle('db:resetCounter', (_e, name) => {
  db.resetCounter(name);
  return db.counters();
});

handle('db:deleteBattle', (_e, id) => {
  db.deleteBattle(id);
  send('db:changed');
});

handle('db:clearHistory', (_e, opts = {}) => db.clearHistory(opts));

// История аккаунта с сервера — по кнопке во вкладке «Бои». Без входа не
// спрашивает сервер вовсе.
handle('history:pull', async () => {
  if (!account.isSignedIn) return { skipped: 'signed-out' };
  return historyPull.pull();
});

// Восстановление из резервных копий (Настройки → База данных). Список готовит
// временные копии файлов; оригиналы не открываются — см. restore.js.
handle('restore:list', () => {
  if (restore) restore.close();
  restore = new Restore(db);
  return restore.list();
});
handle('restore:import', (_e, files) => {
  if (!restore) throw new Error('список копий не открыт');
  const out = restore.import(files);
  send('db:changed');
  return out;
});
handle('restore:close', () => {
  if (restore) restore.close();
  restore = null;
});
handle('db:clearPlayers', () => db.clearPlayers());
handle('db:reveal', () => shell.showItemInFolder(db.stats().file));
