// OAuth 代理支持：URL 规范化/脱敏，以及 undici 传输确实经过显式代理。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { fetchViaProxy, maskProxyUrl, normalizeProxyUrl } from '../lib/proxy.js';

test('代理 URL：只接受 http(s)，补齐默认 scheme，保留凭据', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890/');
  assert.equal(normalizeProxyUrl(' http://127.0.0.1:7890 '), 'http://127.0.0.1:7890/');
  assert.equal(normalizeProxyUrl('https://proxy.example:8443'), 'https://proxy.example:8443/');
  assert.equal(normalizeProxyUrl('http://alice:s3cret@127.0.0.1:7890'), 'http://alice:s3cret@127.0.0.1:7890/');

  for (const bad of [
    '', '   ', null, 42,
    'socks5://127.0.0.1:1080', 'socks://127.0.0.1:1080', 'pac+http://127.0.0.1/proxy.pac',
    'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890/?a=1', 'http://127.0.0.1:7890/#x',
    'http://127.0.0.1:7890\nfoo', 'http://user:p w@127.0.0.1:7890', 'http://user:%ZZ@127.0.0.1:7890',
    'http://', `http://127.0.0.1:${'1'.repeat(600)}`,
  ]) {
    assert.equal(normalizeProxyUrl(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('代理 URL 脱敏：保留协议、用户名、主机端口，隐藏密码', () => {
  assert.equal(maskProxyUrl('http://alice:s3cret@127.0.0.1:7890'), 'http://alice:****@127.0.0.1:7890');
  assert.equal(maskProxyUrl('https://proxy.example:8443/'), 'https://proxy.example:8443');
  assert.equal(maskProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://:s3cret@127.0.0.1:7890'), 'http://:****@127.0.0.1:7890');
  assert.equal(maskProxyUrl('not a proxy'), '');
  assert.ok(!maskProxyUrl('http://alice:s3cret@127.0.0.1:7890').includes('s3cret'));
});

test('代理传输：请求确实发到显式代理并带回响应', async () => {
  const seen = [];
  const proxyServer = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ via: 'proxy' }));
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();
  try {
    const result = await fetchViaProxy(
      'http://usage.invalid/backend-api/wham/usage',
      { method: 'GET', headers: { authorization: 'Bearer test-token' } },
      `http://127.0.0.1:${port}`,
    );
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.text), { via: 'proxy' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://usage.invalid/backend-api/wham/usage');
    assert.equal(seen[0].authorization, 'Bearer test-token');
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test('代理传输：非法代理直接拒绝，不落到直连', async () => {
  await assert.rejects(
    fetchViaProxy('http://usage.invalid/', {}, 'socks5://127.0.0.1:1080'),
    (error) => error.name === 'ProxyConfigError',
  );
});

test('代理传输：CONNECT 握手挂起时超时仍能及时返回', { timeout: 4000 }, async () => {
  // 接受 TCP 连接并读到 CONNECT，但永不回响应：模拟挂死的代理。
  const sockets = new Set();
  const hangingProxy = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => hangingProxy.listen(0, '127.0.0.1', resolve));
  const { port } = hangingProxy.address();
  try {
    const started = Date.now();
    await assert.rejects(
      fetchViaProxy(
        'https://chatgpt.com/backend-api/wham/usage',
        { method: 'GET', signal: AbortSignal.timeout(300) },
        `http://127.0.0.1:${port}`,
      ),
      (error) => error.name === 'TimeoutError' || error.name === 'AbortError',
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `超时后应立即结算，实际耗时 ${elapsed}ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => hangingProxy.close(resolve));
  }
});
