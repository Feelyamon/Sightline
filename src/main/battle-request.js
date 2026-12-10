'use strict';

// reset() replaces the roster even when two battles start in the same millisecond.
function battleRequest() {
  let serial = 0;
  return {
    invalidate() { serial++; },
    begin(account, battle) {
      const request = ++serial;
      const session = account.session;
      const roster = battle.players;
      return () => request === serial && account.isSignedIn && !!session &&
        account.session === session && battle.players === roster;
    },
  };
}

module.exports = { battleRequest };
