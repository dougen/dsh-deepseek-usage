// 可选复用 dsh-codex-subscription 的当前账号与按账号代理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCodexSubscriptionProxyState,
  selectCodexSubscriptionProxies,
  readCodexSubscription,
} from '../lib/codex-subscription.js';

const proxyFile = (profileDir) => join(profileDir, 'state', 'codex-subscription', 'account-proxies.json');

function vaultRecord({ id = 'local-a', access = 'access-token', accountId = 'acct-1' } = {}) {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: id,
      accounts: [{
        id,
        label: 'Account 1',
        credential: {
          type: 'oauth',
          access,
          refresh: 'refresh-token',
          expires: Date.now() + 3_600_000,
          ...(accountId === '' ? {} : { accountId }),
        },
      }],
    },
  };
}

test('订阅代理状态：账号主/备代理优先于插件默认代理', () => {
  const state = parseCodexSubscriptionProxyState(JSON.stringify({
    version: 1,
    defaultProxy: 'http://127.0.0.1:7890',
    accounts: {
      'local-a': { primary: 'http://127.0.0.1:8001', backup: 'http://127.0.0.1:8002' },
      'local-b': { backup: 'http://127.0.0.1:8003' },
    },
  }));
  assert.equal(state.defaultProxy, 'http://127.0.0.1:7890/');
  assert.deepEqual(selectCodexSubscriptionProxies(state, 'local-a'), ['http://127.0.0.1:8001/', 'http://127.0.0.1:8002/']);
  // 只有备用代理时，升级成主代理（与订阅插件一致）。
  assert.deepEqual(selectCodexSubscriptionProxies(state, 'local-b'), ['http://127.0.0.1:8003/']);
  // 没有账号专属代理时采用插件默认代理。
  assert.deepEqual(selectCodexSubscriptionProxies(state, 'local-c'), ['http://127.0.0.1:7890/']);
  assert.deepEqual(selectCodexSubscriptionProxies({ defaultProxy: null, accounts: {} }, 'local-a'), []);
});

test('订阅代理状态：格式损坏或非法代理整份拒绝', () => {
  for (const raw of [
    'not json',
    JSON.stringify({ version: 2, accounts: {} }),
    JSON.stringify({ version: 1, defaultProxy: 'socks5://127.0.0.1:1080' }),
    JSON.stringify({ version: 1, accounts: { 'local-a': { primary: 'http://127.0.0.1:8001/path' } } }),
    JSON.stringify({ version: 1, accounts: { 'local-a': {} } }),
    JSON.stringify({ version: 1, accounts: [] }),
  ]) {
    assert.throws(() => parseCodexSubscriptionProxyState(raw), JSON.stringify(raw));
  }
});

test('读取订阅插件当前账号：账号记录与 profile 代理文件', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-usage-codex-subs-'));
  try {
    mkdirSync(join(profileDir, 'state', 'codex-subscription'), { recursive: true });
    writeFileSync(proxyFile(profileDir), JSON.stringify({
      version: 1,
      accounts: { 'local-a': { primary: 'http://127.0.0.1:8001' } },
    }));
    const ctx = {
      credentials: { readRecord: async (key) => (key === 'codex-subscription/accounts' ? vaultRecord() : undefined) },
      get: (name) => (name === 'profileContext' ? { dir: profileDir } : undefined),
    };
    const out = await readCodexSubscription(ctx);
    assert.deepEqual(out, {
      accountKey: 'local-a',
      access: 'access-token',
      accountId: 'acct-1',
      proxies: ['http://127.0.0.1:8001/'],
      proxyInvalid: false,
    });
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
});

test('读取订阅插件当前账号：未安装/未登录返回 null，代理文件损坏时标记无效', async () => {
  assert.equal(await readCodexSubscription({ credentials: {} }), null);
  assert.equal(await readCodexSubscription({
    credentials: { readRecord: async () => undefined },
  }), null);

  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-usage-codex-corrupt-'));
  try {
    mkdirSync(join(profileDir, 'state', 'codex-subscription'), { recursive: true });
    writeFileSync(proxyFile(profileDir), '{broken');
    const ctx = {
      credentials: { readRecord: async () => vaultRecord() },
      get: () => ({ dir: profileDir }),
    };
    const out = await readCodexSubscription(ctx);
    assert.equal(out.proxyInvalid, true);
    assert.deepEqual(out.proxies, []);
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
});
