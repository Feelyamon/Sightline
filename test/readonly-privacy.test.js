'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');

test('desktop does not offer a panel-only action', () => {
  for (const file of ['main/index.js', 'main/preload.js', 'renderer/app.js']) {
    assert.doesNotMatch(read(file), /setPrivacy|\/auth\/privacy/);
  }
  assert.match(read('renderer/index.html'), /id="privacyMode" disabled/);
});

test('late profile cannot replace the current privacy state', async () => {
  const nodes = { accPrivate: {}, privacyMode: {}, privacyToggle: {} };
  const pending = [];
  const source = read('renderer/app.js').match(/let privacyRevision = 0;[\s\S]*?\n\}/)[0];
  const render = vm.runInNewContext(source + '\nrenderPrivacy', {
    $: id => nodes[id],
    window: { wt: { account: { me: () => new Promise(resolve => pending.push(resolve)) } } },
  });
  const old = render({ signedIn: true });
  const current = render({ signedIn: true });
  pending[1]({ private_profile: false });
  await current;
  pending[0]({ private_profile: true });
  await old;
  assert.equal(nodes.privacyMode.checked, false);
  assert.equal(nodes.accPrivate.hidden, true);
  assert.equal(nodes.privacyToggle.hidden, false);
  await render({ signedIn: false });
  assert.equal(nodes.privacyToggle.hidden, true);
});
