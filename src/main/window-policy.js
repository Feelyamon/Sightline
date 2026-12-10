'use strict';

const { pathToFileURL } = require('node:url');
const path = require('node:path');

const page = path.join(__dirname, '..', 'renderer', 'index.html');
const expected = pathToFileURL(page).href;

function restrictWindow(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
}

function trustedSender(win, event) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return !!frame && frame === win.webContents.mainFrame && frame.url.split('#')[0] === expected;
}

module.exports = { page, restrictWindow, trustedSender };
