'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { page, restrictWindow, trustedSender } = require('../src/main/window-policy');

test('accepts only the local main frame of the current window', () => {
  const senderFrame = { url: pathToFileURL(page).href + '#stats' };
  const sender = { mainFrame: senderFrame };
  const win = { webContents: sender, isDestroyed: () => false };
  assert.ok(trustedSender(win, { sender, senderFrame }));
  assert.ok(!trustedSender(win, { sender, senderFrame: { ...senderFrame } }));
  assert.ok(!trustedSender(win, { sender: {}, senderFrame }));
  assert.ok(!trustedSender(win, { sender, senderFrame: null }));
  senderFrame.url = 'https://other.invalid/';
  assert.ok(!trustedSender(win, { sender, senderFrame }));
});

test('denies popups, navigation and embedded webviews', () => {
  const contents = new EventEmitter();
  contents.setWindowOpenHandler = fn => { contents.open = fn; };
  restrictWindow(contents);
  assert.equal(contents.open().action, 'deny');
  for (const type of ['will-navigate', 'will-attach-webview']) {
    let blocked = false;
    contents.emit(type, { preventDefault() { blocked = true; } });
    assert.ok(blocked);
  }
});
