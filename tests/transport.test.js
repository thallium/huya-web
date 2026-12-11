import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {buffer} from 'node:stream/consumers';
import {fetchMedia, boundedText, HEADERS} from '../lib/huya.js';

const base = 'https://al.hls.huya.com';

// Substitute only the socket destination. Exercise real HTTP framing, flow
// control and cancellation without relaxing the production HTTPS allowlist.
async function mockCDN(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Media used fetch'));
  t.mock.method(https, 'get', (url, options, callback) =>
    http.get('http://127.0.0.1:' + server.address().port + url.pathname + url.search, options, callback));
}

test('socket FIN while a 64 KiB media response is paused preserves all bytes', async t => {
  const data = Buffer.alloc(65536, 0x61);
  await mockCDN(t, (_, res) => {
    res.writeHead(200, {'Content-Length': data.length, Connection: 'close'});
    res.end(data);
  });
  const response = await fetchMedia(base + '/segment.ts');
  await delay(100);
  assert.deepEqual(await buffer(response.body), data);
});

test('truncated input fails only its stream and the next playlist still loads', async t => {
  await mockCDN(t, (req, res) => {
    if (req.url === '/live.flv') {
      res.writeHead(200, {'Content-Length': 1024, Connection: 'close'});
      res.end('partial');
    } else res.end('#EXTM3U');
  });
  const live = await fetchMedia(base + '/live.flv');
  await assert.rejects(buffer(live.body), {code: 'ECONNRESET'});
  assert.equal(await boundedText(await fetchMedia(base + '/index.m3u8')), '#EXTM3U');
});

test('media abort and playlist size limits release open CDN responses', {timeout: 5000}, async t => {
  let closed;
  await mockCDN(t, (_, res) => {
    closed = once(res, 'close');
    res.write('ongoing');
  });
  const controller = new AbortController();
  const live = await fetchMedia(base + '/live.flv', {signal: controller.signal});
  const reading = buffer(live.body);
  controller.abort();
  await assert.rejects(reading);
  await closed;
  await assert.rejects(boundedText(await fetchMedia(base + '/large'), 3), /too large/);
  await closed;
  await assert.rejects(fetchMedia(base + '/cancelled', {signal: controller.signal}), {name:'AbortError'});
});

test('redirects retain range and signed URL, enforce CDN restrictions and preserve recovery status', async t => {
  await mockCDN(t, (req, res) => {
    if (req.url === '/signed?token=abc') {
      assert.equal(req.headers.range, 'bytes=0-2');
      assert.equal(req.headers.referer, HEADERS.Referer);
      assert.equal(req.headers['accept-encoding'], 'identity');
      res.writeHead(206, {'Content-Range':'bytes 0-2/10'}).end('abc');
    } else if (req.url === '/expired') res.writeHead(403).end();
    else {
      const location = {'/start':'/signed?token=abc', '/unsafe':'https://example.org/', '/loop':'/loop'}[req.url];
      res.writeHead(302, {location}).end();
    }
  });
  const response = await fetchMedia(base + '/start', {headers:{Range:'bytes=0-2'}});
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 0-2/10');
  assert.equal(response.url, base + '/signed?token=abc');
  assert.equal(await boundedText(response), 'abc');
  await assert.rejects(fetchMedia(base + '/expired'), {upstreamStatus:403});
  await assert.rejects(fetchMedia(base + '/unsafe'), /Unsupported Huya CDN host/);
  await assert.rejects(fetchMedia(base + '/loop'), /Too many CDN redirects/);
});
