'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { getJson } = require('../src/main/wt-client');

function reply(t, chunks) {
  const response = Readable.from(chunks);
  response.statusCode = 200;
  t.mock.method(http, 'get', (_, callback) => {
    callback(response);
    return new EventEmitter();
  });
  return response;
}

test('rejects cumulative overflow without Content-Length', async t => {
  const stream = reply(t, [Buffer.alloc(4 * 1024 * 1024), Buffer.of(32)]);
  await assert.rejects(getJson('/test'), /Слишком большой/);
  assert.ok(stream.destroyed);
});

test('decodes UTF-8 across chunks', async t => {
  const data = Buffer.from(JSON.stringify('ёж'));
  reply(t, [data.subarray(0, 2), data.subarray(2)]);
  assert.equal(await getJson('/test'), 'ёж');
});
