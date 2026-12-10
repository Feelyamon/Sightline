'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { battleRequest } = require('../src/main/battle-request');

for (const change of ['session', 'logout', 'battle', 'stop', 'newer']) {
  test('reject late reply after ' + change, () => {
    const account = { session: {}, isSignedIn: true };
    const battle = { players: new Map() };
    const guard = battleRequest();
    const current = guard.begin(account, battle);
    assert.ok(current());
    if (change === 'session') account.session = {};
    if (change === 'logout') account.isSignedIn = false;
    if (change === 'battle') battle.players = new Map();
    if (change === 'stop') guard.invalidate();
    if (change === 'newer') assert.ok(guard.begin(account, battle)());
    assert.ok(!current());
  });
}
