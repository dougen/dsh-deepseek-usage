// 宿主侧路由的确定性断言：信任围栏、错误文案不外泄、余额缺失不伪装成 0。
// `@deepseek-ai/dsh-credentials` 不在本地安装，用 loader 钩子给它一个桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';

const CREDENTIALS_STUB = `
export function credentialRef(name) { return { kind: 'credential-ref', name }; }
export default { credentialRef };
`;

/**
 * schemastery 桩：Config 只需要一个能链式调用的 schema 对象。
 * 宿主运行时由 DSH 提供真实的 @deepseek-ai/schemastery；测试不在本地安装依赖，
 * 用 Proxy 让 object/array/string/union/const 以及 .required()/.default()/.volatile()
 * 全部返回自身即可（Config 的值不在测试里做校验）。
 */
const SCHEMASTERY_STUB = `
const chain = () => new Proxy(function () {}, { get: () => chain, apply: () => chain });
const z = {
  object: chain, array: chain, string: chain, number: chain, boolean: chain,
  dict: chain, union: chain, const: chain, any: chain, literal: chain,
};
export default z;
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-credentials') {
      return { url: 'data:text/javascript,' + encodeURIComponent(CREDENTIALS_STUB), shortCircuit: true };
    }
    if (specifier === '@deepseek-ai/schemastery') {
      return { url: 'data:text/javascript,' + encodeURIComponent(SCHEMASTERY_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { apply } = await import('../lib/index.js');

/**
 * 默认的 fetch 桩：返回一份正常余额。所有会打上游的用例都靠它，
 * 测试不联网（"回环地址的各种写法都被接受" 那个用例原本会真的打一次
 * api.deepseek.com）。
 *
 * 按 URL 分派：多提供商之后不同 provider 打不同端点，测试要能分别桩掉。
 * `routes` 的键是 URL 子串，值是响应体或 (url, init) => Response。
 * 上游调用同时记进 upstreamCalls，缓存分桶断言用它。
 */
let fetchRoutes = {};
let upstreamCalls = [];

const defaultFetch = async () => new Response(JSON.stringify({
  is_available: true,
  balance_infos: [{ total_balance: '12.34', currency: 'CNY' }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

/** 分派桩：命中 routes 的用它的响应，否则回落默认余额。 */
const dispatchFetch = async (url, init) => {
  upstreamCalls.push(String(url));
  const key = Object.keys(fetchRoutes).find((k) => String(url).includes(k));
  if (key === undefined) return defaultFetch(url, init);
  const route = fetchRoutes[key];
  return typeof route === 'function' ? route(url, init) : route;
};

globalThis.fetch = dispatchFetch;
const originalFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = originalFetch; });

/**
 * 清掉路由表与调用记录，并把分派桩装回 globalThis.fetch。
 *
 * 既有用例在自己的 try/finally 里把 fetch 换成一次性桩再恢复 originalFetch；
 * 恢复后它仍是 dispatchFetch，但为防某个用例漏了 finally，这里显式装回。
 */
function resetFetch() {
  fetchRoutes = {};
  upstreamCalls = [];
  globalThis.fetch = dispatchFetch;
}

/** 造一个最小的 ctx：记录注册进来的路由，可注入凭据与取价。 */
let keySeq = 0;
function makeCtx(options = {}) {
  const routes = new Map();
  // 每个 ctx 用不同的 Key：宿主按 Key 值缓存账户快照，测试之间不能互相命中。
  keySeq += 1;
  const key = options.key === undefined ? `sk-test-${keySeq}` : options.key;
  const ctx = {
    logger: { warn() {} },
    credentials: {
      resolve: async (ref) => {
        // 引用名取自 options.refs（缺省只认 DEEPSEEK_API_KEY），
        // 让测试能为不同 provider 配不同密钥。
        const name = ref && typeof ref === 'object' && 'name' in ref ? ref.name : String(ref);
        const value = options.refs ? options.refs[name] : (name === 'DEEPSEEK_API_KEY' ? key : undefined);
        return value === undefined || value === null ? undefined : { value };
      },
      // 记录 API：DeepSeek 账号登录的 grant 走这里（options.grant 注入令牌）。
      readRecord: async (key) => {
        const recordName = key && typeof key === "object" && "name" in key ? key.name : String(key);
        if (recordName === "codex-subscription/accounts" && options.codexSubscription !== undefined) {
          return options.codexSubscription;
        }
        if (options.grant === undefined) return undefined;
        if (recordName !== "deepseek-account-platform/default") return undefined;
        return { kind: "grant", payload: { token: options.grant } };
      },
      set: async () => {},
      unset: async () => {},
    },
    get(name) {
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => ({
            provider: options.provider ?? 'deepseek-official',
            model: options.model ?? 'deepseek-flash',
          }),
        };
      }
      if (name === 'llm') {
        return {
          listProviders: () => (options.registered ?? [{ id: 'deepseek-official', name: 'DeepSeek' }]),
          listConfigurableProviders: () => (options.declared ?? []),
        };
      }
      if (name === 'profileContext') {
        return options.profileDir === undefined ? undefined : { dir: options.profileDir };
      }
      return undefined;
    },
    effect(fn) {
      fn();
      return () => {};
    },
    webServer: {
      host: options.bindHost ?? '127.0.0.1',
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  return { ctx, routes };
}

/** 复刻 dsh-codex-subscription v3.6.1 在 DSH 凭据服务里的账号 vault 记录。 */
function codexVaultRecord({
  id = 'local-a',
  access = 'sub-access-token',
  accountId = 'acct-sub',
} = {}) {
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
          refresh: 'sub-refresh-token',
          expires: Date.now() + 3_600_000,
          ...(accountId === '' ? {} : { accountId }),
        },
      }],
    },
  };
}

/** 造一个最小的 req/res。 */
function makeReq(headers = {}, url = '/api/deepseek-usage?lang=zh', method = 'GET') {
  return { headers, url, method };
}

/**
 * 造一个 POST /token 请求：正文是只读流、headers 是普通对象——与宿主交来的
 * Node IncomingMessage 同形。不能再用 Response 形态的替身：那会把"按 Fetch 读法
 * 读取 Node 请求"这个 bug 盖住（issue #7）。
 *
 * `chunked` 模拟分块传输：不声明 Content-Length，正文分两块到达。
 */
function makePost(payload, { chunked = false, path = '/api/deepseek-usage/token' } = {}) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = Buffer.from(text, 'utf8');
  const half = Math.ceil(body.length / 2);
  const chunks = chunked ? [body.subarray(0, half), body.subarray(half)] : [body];
  const req = Readable.from(chunks, { objectMode: false });
  req.method = 'POST';
  req.url = path;
  req.headers = {
    host: '127.0.0.1:64452',
    'content-type': 'application/json',
    ...(chunked ? {} : { 'content-length': String(body.length) }),
  };
  return req;
}

function makeRes() {
  const res = {
    statusCode: 0,
    headersSent: false,
    body: undefined,
    writeHead(status) { res.statusCode = status; res.headersSent = true; },
    end(chunk) { res.body = chunk; },
  };
  return res;
}

async function call(route, req) {
  const res = makeRes();
  await route.handler(req, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

/**
 * DSH 0.2.2-rc.2 起 WebServer 路由默认 auth: "required"：不显式声明，
 * 无认证提供者的组合会 503、本机脚本会 401。四条路由都要自己写死 anonymous。
 */
test('每条路由都显式声明匿名准入', () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  assert.deepEqual([...routes.keys()].sort(), [
    '/api/deepseek-usage',
    '/api/deepseek-usage/accounts',
    '/api/deepseek-usage/holidays',
    '/api/deepseek-usage/proxy',
    '/api/deepseek-usage/token',
  ]);
  for (const [path, route] of routes) {
    assert.equal(route.auth, 'anonymous', `${path} 必须显式声明 auth: anonymous`);
  }
});

test('非 GET 方法被拒绝', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({}, '/api/deepseek-usage', 'POST'));
  assert.equal(res.status, 405);
});

test('非本机 Host 被拒绝', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  for (const host of ['evil.example:64452', '10.0.0.7:64452']) {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host }));
    assert.equal(res.status, 403, `${host} 应被拒绝`);
  }
});

test('回环地址的各种写法都被接受', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  for (const host of ['127.0.0.1:64452', '127.0.0.2:64452', 'localhost:64452', '[::1]:64452', '[::ffff:127.0.0.1]:64452']) {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host }));
    assert.notEqual(res.status, 403, `${host} 应被接受`);
  }
});

test('监听器绑定的地址也被接受（--host 部署）', async () => {
  const { ctx, routes } = makeCtx({ bindHost: '10.0.0.7' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '10.0.0.7:64452' }));
  assert.notEqual(res.status, 403);
});

test('绑定地址是 IPv6 时同样认得出来', async () => {
  const { ctx, routes } = makeCtx({ bindHost: '::1' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '[::1]:64452' }));
  assert.notEqual(res.status, 403);
});

test('跨站请求与异源 Origin 被拒绝', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const route = routes.get('/api/deepseek-usage');
  const crossSite = await call(route, makeReq({ host: '127.0.0.1:64452', 'sec-fetch-site': 'cross-site' }));
  assert.equal(crossSite.status, 403);
  const foreignOrigin = await call(route, makeReq({ host: '127.0.0.1:64452', origin: 'http://evil.example' }));
  assert.equal(foreignOrigin.status, 403);
  const sameOrigin = await call(route, makeReq({ host: '127.0.0.1:64452', origin: 'http://127.0.0.1:64452' }));
  assert.notEqual(sameOrigin.status, 403);
});

test('未配置 Key 时只给出可行动的文案', async () => {
  const { ctx, routes } = makeCtx({ key: null });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.errors, ['未配置 DEEPSEEK_API_KEY']);
  assert.equal(res.body.balance.total, null, '没有余额时是 null，不是 0');
});

test('Key 含非法字符时不把 Key 写进响应', async () => {
  const { ctx, routes } = makeCtx({ key: 'sk-live\nsecond-line' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.equal(res.body.errors.length, 1);
  assert.ok(!JSON.stringify(res.body).includes('sk-live'), '响应里不得出现 Key');
  assert.ok(!JSON.stringify(res.body).includes('second-line'), '响应里不得出现 Key 的其余部分');
});

test('DeepSeek 账号路由用登录 grant 查余额，且不带 Bearer', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(init?.headers ?? {});
    return defaultFetch(url, init);
  };
  try {
    const { ctx, routes } = makeCtx({ provider: 'deepseek-account', grant: 'grant-token-1' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, []);
    assert.equal(res.body.balance.total, 12.34);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]['x-dsh-auth-token'], 'grant-token-1');
    assert.equal(seen[0].Authorization, undefined, 'account 路由不得发 Bearer');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('DeepSeek 账号路由未登录时给出可行动的文案', async () => {
  const { ctx, routes } = makeCtx({ provider: 'deepseek-account' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.errors, ['DeepSeek 账号尚未登录：在设置里登录后即可显示余额']);
  assert.equal(res.body.balance.total, null, '没有余额时是 null，不是 0');
});

test('api-key 路由无 Key 但有账号 grant 时回退到账号余额（fresh profile）', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} });
    return defaultFetch(url, init);
  };
  try {
    // 只有 grant、没有 API Key：默认模型落在 deepseek-official（issue #6 场景）。
    const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: '', grant: 'grant-fallback-1' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, []);
    assert.equal(res.body.balance.total, 12.34);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://api.deepseek.com/user/balance', 'grant 只发往官方源');
    assert.equal(seen[0].headers['x-dsh-auth-token'], 'grant-fallback-1');
    assert.equal(seen[0].headers.Authorization, undefined, '不得把 grant 当 Bearer 发送');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('api-key 路由既无 Key 也无 grant 时仍报未配置 DEEPSEEK_API_KEY', async () => {
  const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: '' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage?lang=en'));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.errors, ['DEEPSEEK_API_KEY is not configured']);
  assert.equal(res.body.balance.total, null);
});

test('api-key 路由 Key 形状非法时不回退到账号 grant', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url));
    return defaultFetch(url, init);
  };
  try {
    // key 含空格 → isUsableKey 判为 unusable，不应被账号余额掩盖。
    const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: 'bad key', grant: 'grant-fallback-2' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage?lang=en'));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, ['DEEPSEEK_API_KEY contains invalid characters']);
    assert.equal(seen.length, 0, '不应打上游');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('api-key 路由仍按 Bearer 发送（回归）', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(init?.headers ?? {});
    return defaultFetch(url, init);
  };
  try {
    const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: 'sk-plain-key' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.deepEqual(res.body.errors, []);
    assert.equal(seen[0].Authorization, 'Bearer sk-plain-key');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('账号路由不受 DEEPSEEK_BASE_URL 影响：grant 只发往官方源', async () => {
  const seen = [];
  const previousFetch = globalThis.fetch;
  const previousBase = process.env.DEEPSEEK_BASE_URL;
  process.env.DEEPSEEK_BASE_URL = 'https://relay.example/v1';
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} });
    return defaultFetch(url, init);
  };
  try {
    // 令牌取值与其它用例不同，避开账户快照缓存的同一个桶。
    const { ctx, routes } = makeCtx({ provider: 'deepseek-account', grant: 'grant-token-relay' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.deepEqual(res.body.errors, []);
    assert.equal(seen.length, 1);
    // 宿主只肯把 grant 发到官方推理源；把登录令牌送给中转就是把凭据外泄。
    assert.equal(seen[0].url, 'https://api.deepseek.com/user/balance');
    assert.equal(seen[0].headers['x-dsh-auth-token'], 'grant-token-relay');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = previousBase;
  }
});

test('多币种余额：侧栏取到有余额的 CNY，而非第一位的空 USD', async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    is_available: true,
    balance_infos: [
      { currency: 'USD', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' },
      { currency: 'CNY', total_balance: '58.74', granted_balance: '0.00', topped_up_balance: '58.74' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: 'sk-multi-wallet' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, []);
    assert.equal(res.body.balance.total, 58.74);
    assert.equal(res.body.balance.currency, 'CNY');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('api-key 路由仍遵循 DEEPSEEK_BASE_URL（账号路由的例外不扩大到它）', async () => {
  const seen = [];
  const previousFetch = globalThis.fetch;
  const previousBase = process.env.DEEPSEEK_BASE_URL;
  process.env.DEEPSEEK_BASE_URL = 'https://relay.example/v1';
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} });
    return defaultFetch(url, init);
  };
  try {
    const { ctx, routes } = makeCtx({ provider: 'deepseek-official', key: 'sk-relay-key' });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.deepEqual(res.body.errors, []);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://relay.example/v1/user/balance');
    assert.equal(seen[0].headers.Authorization, 'Bearer sk-relay-key');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = previousBase;
  }
});

test('上游异常不会把异常原文送到浏览器', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('connect ECONNREFUSED 10.0.0.7:443 (internal)'); };
  try {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, ['余额接口无法连接']);
    assert.ok(!JSON.stringify(res.body).includes('10.0.0.7'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('余额单飞按 Key 分桶：换 Key 不会复用旧 Key 的在途请求', async () => {
  // 第一次请求用 sk-A 并挂起（模拟慢响应）；期间凭据换成 sk-B，
  // 第二个请求必须发自己的上游调用，而不是复用 sk-A 的在途 promise。
  let holdFirst = true;
  globalThis.fetch = async () => {
    if (holdFirst) {
      holdFirst = false;
      return new Promise(() => {}); // 永不返回：模拟慢响应
    }
    return new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{ total_balance: '99.99', currency: 'CNY' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let currentKey = 'sk-A';
  const { ctx, routes } = makeCtx();
  ctx.credentials.resolve = async () => ({ value: currentKey });
  apply(ctx);
  const route = routes.get('/api/deepseek-usage');

  void call(route, makeReq({ host: '127.0.0.1:64452' })); // 挂起，不等它
  currentKey = 'sk-B';
  const second = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(second.body.balance.total, 99.99, '换 Key 后必须拿到新 Key 的余额');
});

test('放假日期表过期时宿主会告警（每天一次）', async () => {
  const warnings = [];
  const { ctx, routes } = makeCtx();
  ctx.logger = { warn: (m) => warnings.push(String(m)) };
  apply(ctx);

  const realNow = Date.now;
  try {
    // 表覆盖当年时不该告警。
    Date.now = () => Date.parse('2027-10-08T10:00:00+08:00');
    await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(warnings.filter((w) => w.includes('放假日期表未覆盖')).length, 0, '表覆盖当年时不应告警');

    // 把时钟拨到 2028：表还没覆盖那一年，必须告警，且文案要指出该改哪个常量。
    Date.now = () => Date.parse('2028-01-03T10:00:00+08:00');
    await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    const warns = warnings.filter((w) => w.includes('放假日期表未覆盖'));
    assert.equal(warns.length, 1, '表未覆盖当年时必须告警一次');
    assert.ok(warns[0].includes('HOLIDAY_TABLE_THROUGH_YEAR'), `告警文案应指出要改的常量，实际：${warns[0]}`);
  } finally {
    Date.now = realNow;
  }
});

test('宿主内部异常时返回 502，且不把异常原文送进响应', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  // 让 handler 内部抛异常，落到最外层的 catch（502 路径）。
  const realNow = Date.now;
  Date.now = () => { throw new Error('内部故障 sk-live-SECRET-KEY 片段'); };
  try {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 502);
    assert.equal(res.body.message, '插件内部错误');
    assert.ok(!JSON.stringify(res.body).includes('SECRET'), '502 响应里不得出现异常原文');
  } finally {
    Date.now = realNow;
  }
});

test('余额缓存按 Key 分桶：换 Key 后不会命中旧 Key 的缓存', async () => {
  const upstream = [];
  globalThis.fetch = async () => {
    upstream.push('call');
    return new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{ total_balance: upstream.length === 1 ? '11.11' : '99.99', currency: 'CNY' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let currentKey = 'sk-cache-A';
  const { ctx, routes } = makeCtx();
  ctx.credentials.resolve = async () => ({ value: currentKey });
  apply(ctx);
  const route = routes.get('/api/deepseek-usage');

  const first = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(first.body.balance.total, 11.11);

  // 同一个 Key 再问：命中缓存，不再打上游。
  const again = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(again.body.balance.total, 11.11);
  assert.equal(upstream.length, 1, '同一个 Key 的第二次请求应命中缓存');

  // 换 Key：不能命中旧 Key 的缓存，必须打自己的上游调用。
  currentKey = 'sk-cache-B';
  const other = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(other.body.balance.total, 99.99, '换 Key 后必须拿到新 Key 的余额');
  assert.equal(upstream.length, 2, '换 Key 后必须重新打上游');
});

test('余额缺失时报错而不是伪装成 0 元', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ is_available: true, balance_infos: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  try {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.body.balance.total, null, 'total 必须是 null');
    assert.deepEqual(res.body.errors, ['余额接口没有返回余额']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('响应体超限时按"无法解析"处理，不当成网络故障', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('x'.repeat(70 * 1024), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  try {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.deepEqual(res.body.errors, ['余额接口返回了无法解析的内容']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('账户不可用时给出可行动的文案', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    is_available: false,
    balance_infos: [{ total_balance: '1.00', currency: 'CNY' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.deepEqual(res.body.errors, ['账户当前不可用']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('官方路由上的模型给单价，第三方路由上的模型不给', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    is_available: true,
    balance_infos: [{ total_balance: '12.34', currency: 'CNY' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const official = makeCtx({ provider: 'deepseek-official', model: 'deepseek-flash' });
    apply(official.ctx);
    const a = await call(official.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(a.body.tier.known, true);
    // 单价随峰谷时段变化（高峰 2 / 空闲 1），断言"是表里的数"而不是某个具体值。
    assert.ok([1, 2].includes(a.body.tier.input), `单价应来自价格表，实际 ${a.body.tier.input}`);
    assert.equal(a.body.tier.model, 'deepseek-flash');

    const router = makeCtx({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' });
    apply(router.ctx);
    const b = await call(router.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(b.body.tier.known, false, '第三方路由的模型不该计价');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('假期路由也只接受本机来源', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/holidays');
  const ok = await call(route, makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage/holidays'));
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.body.ranges));
  assert.deepEqual(
    ok.body.ranges.find(([from, to]) => from === '2027-02-05' && to === '2027-02-13'),
    ['2027-02-05', '2027-02-13'],
    '假期表应包含 2027 年春节',
  );
  const denied = await call(route, makeReq({ host: 'evil.example' }, '/api/deepseek-usage/holidays'));
  assert.equal(denied.status, 403);
});

// ---- 多提供商账户 ---------------------------------------------------------

test('Infron 使用独立凭据，返回额度但不泄露账户名或推断模型单价', async () => {
  resetFetch();
  const request = () => makeReq({ host: '127.0.0.1:64452' });
  const opts = { provider: 'infron', model: 'openai/gpt-4o-mini' };
  const missing = makeCtx({ ...opts, refs: { DEEPSEEK_API_KEY: 'unused' } });
  apply(missing.ctx);
  const unavailable = await call(missing.routes.get('/api/deepseek-usage'), request());
  assert.equal(unavailable.body.balance.total, null);
  assert.equal(unavailable.body.balance.currency, 'credits');
  assert.match(unavailable.body.errors.join(' '), /INFRON_API_KEY/);
  assert.equal(upstreamCalls.length, 0);

  const url = 'https://api.onerouter.pro/v1/balance';
  fetchRoutes = {
    [url]: new Response(JSON.stringify({ credit_balance: 0, account_name: 'private-name' })),
  };
  const { ctx, routes } = makeCtx({ ...opts, refs: { INFRON_API_KEY: 'infron-fixture' } });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), request());
  assert.deepEqual(upstreamCalls, [url]);
  assert.equal(res.body.provider.kind, 'balance');
  assert.equal(res.body.balance.total, 0);
  assert.equal(res.body.balance.currency, 'credits');
  assert.equal(res.body.tier.known, false);
  assert.deepEqual(res.body.errors, []);
  assert.doesNotMatch(JSON.stringify(res.body), /private-name|infron-fixture/);
});

test('Infron 自定义路由只用指定凭据，保留路由 id 和额度精度', async () => {
  resetFetch();
  const url = 'https://api.onerouter.pro/v1/balance';
  let authorization;
  fetchRoutes = {
    [url]: (_, init) => {
      authorization = init.headers.Authorization;
      return new Response(JSON.stringify({ credit_balance: 12.125 }));
    },
  };
  const { ctx, routes } = makeCtx({
    provider: 'my-infron-route',
    model: 'deepseek/deepseek-v4-flash',
    refs: { CUSTOM_INFRON_API_KEY: 'custom-fixture', INFRON_API_KEY: 'unused' },
  });
  apply(ctx, {
    providerAliases: [{ provider: 'my-infron-route', capability: 'infron', refs: ['CUSTOM_INFRON_API_KEY'] }],
  });
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(upstreamCalls, [url]);
  assert.equal(authorization, 'Bearer custom-fixture');
  assert.equal(res.body.provider.id, 'my-infron-route');
  assert.equal(res.body.provider.via, 'alias');
  assert.equal(res.body.balance.total, 12.125);
  assert.equal(res.body.balance.currency, 'credits');
  assert.equal(res.body.tier.known, false);
  assert.deepEqual(res.body.errors, []);
});

test('当前 provider 是 moonshotai 时返回 moonshot 余额，不是 DeepSeek 的', async () => {
  resetFetch();
  fetchRoutes = {
    'moonshot.ai/v1/users/me/balance': new Response(JSON.stringify({
      code: 0,
      data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'moonshotai',
    refs: { MOONSHOT_API_KEY: 'sk-moonshot' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.equal(res.body.provider.id, 'moonshotai');
  assert.equal(res.body.provider.kind, 'balance');
  assert.equal(res.body.balance.total, 49.58894);
  assert.equal(res.body.balance.currency, 'USD');
  assert.deepEqual(res.body.errors, []);
});

test('订阅制 provider 返回最紧窗口的百分比，不返回余额', async () => {
  resetFetch();
  fetchRoutes = {
    'opencode.ai/inference/go/v1/usage': new Response(JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: 4, resetsAt: '2026-08-13T16:00:00.000Z' },
        weekly: { status: 'ok', percent: 34 },
        monthly: { status: 'ok', percent: 12 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'opencode',
    refs: { OPENCODE_API_KEY: 'sk-oc' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'usage');
  assert.equal(res.body.balance.total, null, '订阅制没有余额，必须是 null 而不是 0');
  assert.equal(res.body.usage.windows.length, 3);
  assert.equal(res.body.usage.windows[1].percent, 34, '周窗口是三者里最紧的');
  assert.deepEqual(res.body.errors, []);
});

test('订阅制路由上的 DeepSeek 模型：仍返回峰谷时段，但 known=false 不显示单价', async () => {
  resetFetch();
  fetchRoutes = {
    'opencode.ai/inference/go/v1/usage': new Response(JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: 12 },
        weekly: { status: 'ok', percent: 34 },
        monthly: { status: 'ok', percent: 56 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    refs: { OPENCODE_GO_API_KEY: 'sk-oc-go' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'usage');
  assert.equal(res.body.tier.known, false, '订阅制不走按 token 计价');
  assert.ok(res.body.tier.window === 'peak' || res.body.tier.window === 'idle', '仍应给出峰谷时段');
  assert.equal(res.body.peak, res.body.tier.window === 'peak');
  assert.ok(Number.isFinite(res.body.next.at), '应给出下一次峰谷切换时刻');
  assert.ok(res.body.next.at > Date.now(), '切换时刻必须在将来');
});

test('订阅制路由上的非 DeepSeek 模型：不虚构峰谷时段', async () => {
  resetFetch();
  fetchRoutes = {
    'opencode.ai/inference/go/v1/usage': new Response(JSON.stringify({
      usage: { rolling: { status: 'ok', percent: 12 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'opencode-go',
    model: 'minimax-m3',
    refs: { OPENCODE_GO_API_KEY: 'sk-oc-go' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.tier.window, null);
  assert.equal(res.body.next.at, null);
});

test('provider 没有可查接口时卡片置空并说明原因，不显示任何数字', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({ provider: 'google' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'none');
  assert.equal(res.body.provider.reason, 'cloudAuthOnly');
  assert.equal(res.body.balance.total, null);
  assert.equal(res.body.usage, null);
  assert.equal(res.body.errors.length, 1);
  // 未在目录里声明时显示名就是路由 id 本身，所以是 `google` 而不是 `Google`。
  assert.match(res.body.errors[0], /当前插件不支持 google/);
  assert.equal(upstreamCalls.length, 0, '不可查的 provider 不该打任何上游');
});

test('未配密钥时文案点名该配的引用', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({ provider: 'moonshotai', refs: {} });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.balance.total, null);
  assert.deepEqual(res.body.errors, ['未配置 MOONSHOTAI_API_KEY']);
});

test('OAuth provider：未填令牌时提示填写，不猜数字', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({ provider: 'anthropic', refs: {} });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'oauth');
  assert.equal(res.body.usage, null);
  assert.deepEqual(res.body.errors, ['尚未填写该提供商的 OAuth 令牌']);
  assert.equal(upstreamCalls.length, 0);
});

test('OAuth provider：填了令牌后按限流头给出 5h/7d', async () => {
  resetFetch();
  fetchRoutes = {
    '/api/oauth/usage': new Response('{}', { status: 403 }),
    '/v1/messages': new Response('{}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-5h-utilization': '0.33',
        'anthropic-ratelimit-unified-5h-reset': '1789882800',
        'anthropic-ratelimit-unified-7d-utilization': '0.13',
      },
    }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'anthropic',
    refs: { DSH_USAGE_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-test' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(res.body.errors, []);
  assert.deepEqual(res.body.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.equal(res.body.usage.windows[0].percent, 33);
  assert.equal(res.body.usage.windows[0].resetsAt, 1789882800000);
});

test('/accounts：映射元数据与 OAuth 令牌状态，不查上游', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({
    provider: 'anthropic',
    refs: { DSH_USAGE_CLAUDE_OAUTH_TOKEN: 'sk-ant-SECRET-VALUE' },
    registered: [
      { id: 'anthropic', name: 'Anthropic' },
      { id: 'dsh-opencode-go', name: 'DSH OpenCode Go' },
    ],
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.equal(upstreamCalls.length, 0, '插件页元数据不查上游');

  const aliasable = res.body.aliasable.map((item) => item.id);
  assert.ok(aliasable.includes('opencode-go'), '受支持提供商应出现在映射选项里');
  assert.ok(aliasable.includes('moonshotai'));
  // OAuth 目标可以作为映射目标：凭据引用不参与，令牌在「订阅令牌」区写入。
  assert.ok(aliasable.includes('anthropic'));
  assert.ok(aliasable.includes('openai-codex'));
  assert.equal(res.body.aliasable.find((item) => item.id === 'anthropic').kind, 'oauth');
  assert.equal(aliasable.includes('deepseek-account'), false, '账号登录路由不能作为映射目标');
  assert.equal(aliasable.includes('deepseek'), false, 'deepseek 是 deepseek-official 的同账户路由，只留一条');

  assert.deepEqual(res.body.unmapped.map((item) => item.id), ['dsh-opencode-go']);
  assert.equal(res.body.unmapped[0].displayName, 'DSH OpenCode Go', '未识别路由用插件声明的名字');

  // OAuth 条目始终同时给出，令牌值永不出现在响应里。
  assert.deepEqual(res.body.oauth, [{
    id: 'anthropic',
    displayName: 'Claude Code',
    configured: true,
    proxy: { configured: false, display: '' },
  }, {
    id: 'openai-codex',
    displayName: 'OpenAI Codex',
    configured: false,
    proxy: { configured: false, display: '' },
  }]);
  assert.ok(!JSON.stringify(res.body).includes('SECRET'), '响应里不得出现令牌');
  assert.ok(!JSON.stringify(res.body).includes('sk-ant-'), '响应里不得出现令牌');
});

test('/accounts：没有检测到 Claude / Codex 路由时也列出两个 OAuth 配置项', async () => {
  resetFetch();
  // 没有任何一条 OAuth 路由 / 当前选中 —— 仍给出两个配置项，方便预填令牌与代理。
  const absent = makeCtx({
    provider: 'moonshotai',
    refs: { MOONSHOT_API_KEY: 'sk-oauth-detect-none' },
    registered: [{ id: 'moonshotai', name: 'Moonshot' }],
  });
  apply(absent.ctx);
  const none = await call(absent.routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(none.body.oauth.map((item) => item.id), ['anthropic', 'openai-codex']);
  assert.deepEqual(none.body.oauth.map((item) => item.configured), [false, false]);

  // 注册了 anthropic 路由时同样两项都在。
  const partial = makeCtx({
    provider: 'moonshotai',
    refs: { MOONSHOT_API_KEY: 'sk-oauth-detect-partial' },
    registered: [{ id: 'anthropic', name: 'Anthropic' }],
  });
  apply(partial.ctx);
  const some = await call(partial.routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(some.body.oauth.map((item) => item.id), ['anthropic', 'openai-codex']);
  assert.equal(some.body.oauth[0].configured, false);
});

test('/accounts：映射到 OAuth 目标时也给出令牌状态', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({
    provider: 'dsh-codex',
    registered: [{ id: 'dsh-codex', name: 'Codex (third-party)' }],
  });
  apply(ctx, { providerAliases: [{ provider: 'dsh-codex', capability: 'openai-codex' }] });
  const res = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.equal(upstreamCalls.length, 0);
  assert.deepEqual(res.body.oauth, [{
    id: 'anthropic',
    displayName: 'Claude Code',
    configured: false,
    proxy: { configured: false, display: '' },
  }, {
    id: 'openai-codex',
    displayName: 'OpenAI Codex',
    configured: false,
    proxy: { configured: false, display: '' },
  }]);
  assert.deepEqual(res.body.unmapped, [], '映射后不再算未识别');
});

test('/accounts：chatgpt-codex 路由按 Codex 能力给出令牌状态', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({
    provider: 'chatgpt-codex',
    refs: { DSH_USAGE_CODEX_OAUTH_TOKEN: 'codex-token' },
    registered: [{ id: 'chatgpt-codex', name: 'ChatGPT Codex' }],
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.oauth, [{
    id: 'anthropic',
    displayName: 'Claude Code',
    configured: false,
    proxy: { configured: false, display: '' },
  }, {
    id: 'openai-codex',
    displayName: 'OpenAI Codex',
    configured: true,
    proxy: { configured: false, display: '' },
  }]);
  assert.deepEqual(res.body.unmapped, [], '别名路由是内置支持的，不是未识别');
});

test('用户映射到 OAuth 目标：按订阅令牌读取，并带 Codex 账号 ID', async () => {
  resetFetch();
  const seen = [];
  fetchRoutes = {
    'chatgpt.com/backend-api/wham/usage': (url, init) => {
      seen.push(init.headers);
      return new Response(JSON.stringify({
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1793622189 },
          secondary_window: { used_percent: 50, limit_window_seconds: 604800, reset_at: 1794182400 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const { ctx, routes } = makeCtx({
    provider: 'dsh-codex',
    model: 'gpt-6.1-sol',
    refs: { DSH_USAGE_CODEX_OAUTH_TOKEN: 'codex-oauth-token', DSH_USAGE_CODEX_ACCOUNT_ID: 'acct-123' },
    registered: [{ id: 'dsh-codex', name: 'Codex (third-party)' }],
  });
  apply(ctx, { providerAliases: [{ provider: 'dsh-codex', capability: 'openai-codex' }] });
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.id, 'dsh-codex');
  assert.equal(res.body.provider.kind, 'oauth');
  assert.equal(res.body.provider.via, 'alias');
  assert.deepEqual(res.body.errors, []);
  assert.deepEqual(res.body.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.equal(res.body.usage.windows[0].percent, 25);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].Authorization, 'Bearer codex-oauth-token');
  assert.equal(seen[0]['ChatGPT-Account-Id'], 'acct-123');
});

test('/accounts：只接受本机 GET', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/accounts');
  const denied = await call(route, makeReq({ host: 'evil.example' }, '/api/deepseek-usage/accounts'));
  assert.equal(denied.status, 403);
  const post = await call(route, makeReq({}, '/api/deepseek-usage/accounts', 'POST'));
  assert.equal(post.status, 405);
});

test('/token：写入后立即可查，清除后回到未填写', async () => {
  resetFetch();
  const stored = {};
  const { ctx, routes } = makeCtx({
    provider: 'anthropic',
    refs: {},
    registered: [{ id: 'anthropic', name: 'Anthropic' }],
    declared: [{ provider: 'anthropic', displayName: 'Anthropic' }],
  });
  // 让 credentials.set/unset 真的落到 stored，宿主的缓存也要跟着失效。
  ctx.credentials.set = async (ref, value) => { stored[ref.name] = value; };
  ctx.credentials.unset = async (ref) => { delete stored[ref.name]; };
  ctx.credentials.resolve = async (ref) => (stored[ref.name] === undefined ? undefined : { value: stored[ref.name] });
  apply(ctx);
  const tokenRoute = routes.get('/api/deepseek-usage/token');

  // 写之前：未填写。
  const before = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(before.body.errors, ['尚未填写该提供商的 OAuth 令牌']);

  const written = await call(tokenRoute, makePost({ provider: 'anthropic', token: 'sk-ant-oat01-abc' }));
  assert.equal(written.status, 200);
  assert.equal(written.body.configured, true);
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, 'sk-ant-oat01-abc');
  assert.ok(!JSON.stringify(written.body).includes('sk-ant-oat01-abc'), '响应不得回传令牌');

  // 插件页的令牌状态跟着变，但响应里没有令牌本身。
  const page = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(page.body.oauth, [{
    id: 'anthropic',
    displayName: 'Claude Code',
    configured: true,
    proxy: { configured: false, display: '' },
  }, {
    id: 'openai-codex',
    displayName: 'OpenAI Codex',
    configured: false,
    proxy: { configured: false, display: '' },
  }]);
  assert.ok(!JSON.stringify(page.body).includes('sk-ant-oat01-abc'));

  const cleared = await call(tokenRoute, makePost({ provider: 'anthropic', token: '' }));
  assert.equal(cleared.body.configured, false);
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, undefined);
});

test('/token：只接受本机 POST 与白名单内的 provider', async () => {
  const { ctx, routes } = makeCtx();
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/token');
  const denied = await call(route, makeReq({ host: 'evil.example' }, '/api/deepseek-usage/token', 'POST'));
  assert.equal(denied.status, 403);
  const get = await call(route, makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage/token'));
  assert.equal(get.status, 405);
  const unknown = await call(route, makePost({ provider: 'workbuddy', token: 'x' }));
  assert.equal(unknown.status, 400);
  // 含换行的令牌不能进 HTTP 头，直接拒绝而不是把异常原文抛出去。
  const badKey = await call(route, makePost({ provider: 'anthropic', token: 'sk-ant\nsecond-line' }));
  assert.equal(badKey.status, 400);
  assert.ok(!JSON.stringify(badKey.body).includes('sk-ant'), '拒绝响应里不得出现令牌');
});

test('/proxy：保存后只回传脱敏地址，清除时不动令牌', async () => {
  resetFetch();
  const stored = { DSH_USAGE_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-existing' };
  const { ctx, routes } = makeCtx({ provider: 'anthropic', refs: {} });
  ctx.credentials.set = async (ref, value) => { stored[ref.name] = value; };
  ctx.credentials.unset = async (ref) => { delete stored[ref.name]; };
  ctx.credentials.resolve = async (ref) => (stored[ref.name] === undefined ? undefined : { value: stored[ref.name] });
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/proxy');
  const post = (body) => call(route, makePost(body, { path: '/api/deepseek-usage/proxy' }));

  // 非本机 / 非 POST / 非 OAuth 提供商都不接受。
  assert.equal((await call(route, makeReq({ host: 'evil.example' }, '/api/deepseek-usage/proxy', 'POST'))).status, 403);
  assert.equal((await call(route, makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage/proxy'))).status, 405);
  assert.equal((await post({ provider: 'workbuddy', proxy: 'http://127.0.0.1:7890' })).status, 400);
  assert.equal((await post({ provider: 'anthropic' })).status, 400);

  // 只接受 http(s) 代理，非法值不落库。
  for (const bad of ['socks5://127.0.0.1:1080', 'http://127.0.0.1:7890/path', 'http://user:pw@127.0.0.1:7890/?x=1', 'http://127.0.0.1:7890\nfoo']) {
    const invalid = await post({ provider: 'anthropic', proxy: bad });
    assert.equal(invalid.status, 400, bad);
    assert.equal(invalid.body.error, 'proxy');
    assert.equal(stored.DSH_USAGE_CLAUDE_PROXY, undefined, '非法代理不得写入凭据');
  }

  const saved = await post({ provider: 'anthropic', proxy: 'alice:s3cret@127.0.0.1:7890' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.configured, true);
  assert.equal(saved.body.display, 'http://alice:****@127.0.0.1:7890');
  assert.equal(stored.DSH_USAGE_CLAUDE_PROXY, 'http://alice:s3cret@127.0.0.1:7890/');
  assert.ok(!JSON.stringify(saved.body).includes('s3cret'), '响应不得回传代理密码');

  const page = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(page.body.oauth[0].proxy, {
    configured: true,
    display: 'http://alice:****@127.0.0.1:7890',
  });
  assert.ok(!JSON.stringify(page.body).includes('s3cret'), '插件页元数据不得回传代理密码');

  const cleared = await post({ provider: 'anthropic', proxy: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.configured, false);
  assert.equal(stored.DSH_USAGE_CLAUDE_PROXY, undefined);
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, 'sk-ant-oat01-existing', '清除代理不得删除令牌');
});

test('OAuth 用量查询：代理无效或不可用时 fail-closed，不回退直连', async () => {
  resetFetch();
  // 一个收到 CONNECT 就回 502 的本机代理：模拟代理进程在但不通。
  let connectAttempts = 0;
  const proxyServer = http.createServer((req, res) => {
    connectAttempts += 1;
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end();
  });
  proxyServer.on('connect', (req, socket) => {
    connectAttempts += 1;
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    socket.destroy();
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();
  try {
    const { ctx, routes } = makeCtx({
      provider: 'openai-codex',
      refs: {
        DSH_USAGE_CODEX_OAUTH_TOKEN: 'codex-token',
        DSH_USAGE_CODEX_ACCOUNT_ID: 'acct-123',
        DSH_USAGE_CODEX_PROXY: `http://127.0.0.1:${port}`,
      },
    });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.equal(res.body.usage, null);
    assert.deepEqual(res.body.errors, ['通过代理访问账户接口失败'], '代理失败不能被报成令牌失效或直连成功');
    assert.equal(upstreamCalls.length, 0, '配置了代理就不得回退到宿主的 global fetch');
    assert.ok(connectAttempts > 0, '请求应尝试经过配置的代理');
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }

  // 代理配置本身非法：连代理请求都不发。
  resetFetch();
  const invalid = makeCtx({
    provider: 'dsh-codex',
    refs: { DSH_USAGE_CODEX_OAUTH_TOKEN: 'codex-token', DSH_USAGE_CODEX_PROXY: 'socks5://127.0.0.1:1080' },
  });
  apply(invalid.ctx, { providerAliases: [{ provider: 'dsh-codex', capability: 'openai-codex' }] });
  const out = await call(invalid.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(out.body.provider.kind, 'oauth');
  assert.equal(out.body.provider.via, 'alias');
  assert.equal(out.body.usage, null);
  assert.deepEqual(out.body.errors, ['代理配置无效，请检查代理地址']);
  assert.equal(upstreamCalls.length, 0);
});

test('OpenAI Codex：本插件未填令牌时复用订阅插件当前账号', async () => {
  resetFetch();
  const seen = [];
  fetchRoutes = {
    'chatgpt.com/backend-api/wham/usage': (url, init) => {
      seen.push(init.headers);
      return new Response(JSON.stringify({
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 12, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 34, limit_window_seconds: 604800 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const { ctx, routes } = makeCtx({
    provider: 'openai-codex',
    refs: {},
    codexSubscription: codexVaultRecord({ access: 'sub-access-token', accountId: 'acct-sub' }),
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.errors, []);
  assert.deepEqual(res.body.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.equal(seen[0].Authorization, 'Bearer sub-access-token');
  assert.equal(seen[0]['ChatGPT-Account-Id'], 'acct-sub');

  const page = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  const codex = page.body.oauth.find((item) => item.id === 'openai-codex');
  assert.equal(codex.configured, true, '账号配置应显示已就绪');
});

test('OpenAI Codex：令牌匹配订阅插件账号时复用其按账号代理', async () => {
  resetFetch();
  let connectAttempts = 0;
  const proxyServer = http.createServer((req, res) => {
    connectAttempts += 1;
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end();
  });
  proxyServer.on('connect', (req, socket) => {
    connectAttempts += 1;
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    socket.destroy();
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-usage-codex-'));
  try {
    mkdirSync(join(profileDir, 'state', 'codex-subscription'), { recursive: true });
    writeFileSync(join(profileDir, 'state', 'codex-subscription', 'account-proxies.json'), JSON.stringify({
      version: 1,
      accounts: { 'local-a': { primary: `http://127.0.0.1:${port}` } },
    }));
    const { ctx, routes } = makeCtx({
      provider: 'openai-codex',
      refs: { DSH_USAGE_CODEX_OAUTH_TOKEN: 'own-token', DSH_USAGE_CODEX_ACCOUNT_ID: 'acct-123' },
      codexSubscription: codexVaultRecord({ access: 'different-access', accountId: 'acct-123' }),
      profileDir,
    });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.equal(res.body.usage, null);
    assert.deepEqual(res.body.errors, ['通过代理访问账户接口失败']);
    assert.equal(upstreamCalls.length, 0, '已有订阅代理时不得回退到宿主 global fetch');
    assert.ok(connectAttempts > 0, '匹配到账号后应走它的代理');

    const page = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
    const codex = page.body.oauth.find((item) => item.id === 'openai-codex');
    assert.equal(codex.proxy.configured, true);
    assert.equal(codex.proxy.display, `http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
    rmSync(profileDir, { recursive: true, force: true });
  }
});

test('OpenAI Codex：账号 ID 与订阅账号不一致时不借用订阅令牌和代理', async () => {
  resetFetch();
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-usage-codex-mismatch-'));
  try {
    mkdirSync(join(profileDir, 'state', 'codex-subscription'), { recursive: true });
    writeFileSync(join(profileDir, 'state', 'codex-subscription', 'account-proxies.json'), JSON.stringify({
      version: 1,
      accounts: { 'local-a': { primary: 'http://127.0.0.1:9' } },
    }));
    const { ctx, routes } = makeCtx({
      provider: 'openai-codex',
      refs: { DSH_USAGE_CODEX_ACCOUNT_ID: 'acct-other' },
      codexSubscription: codexVaultRecord({ access: 'sub-access-token', accountId: 'acct-sub' }),
      profileDir,
    });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
    assert.equal(res.status, 200);
    assert.equal(res.body.usage, null);
    assert.deepEqual(res.body.errors, ['尚未填写该提供商的 OAuth 令牌'], '账号不一致时不得借用订阅令牌');
    assert.equal(upstreamCalls.length, 0);

    const page = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
    const codex = page.body.oauth.find((item) => item.id === 'openai-codex');
    assert.equal(codex.configured, false);
    assert.deepEqual(codex.proxy, { configured: false, display: '' });
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
});

// ---- /token 入站正文（issue #7）-------------------------------------------

/** 生成指定字节数（UTF-8）的合法 /token 请求正文。 */
function tokenBodyOfSize(bytes) {
  const prefix = '{"provider":"anthropic","token":"';
  const suffix = '"}';
  const fill = bytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  return `${prefix}${'x'.repeat(fill)}${suffix}`;
}

test('/token：恰好 8 KiB 的正文可以保存，超一字节返回 413', async () => {
  const stored = {};
  const { ctx, routes } = makeCtx({ provider: 'anthropic', refs: {} });
  ctx.credentials.set = async (ref, value) => { stored[ref.name] = value; };
  ctx.credentials.unset = async (ref) => { delete stored[ref.name]; };
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/token');

  const atLimit = tokenBodyOfSize(8 * 1024);
  assert.equal(Buffer.byteLength(atLimit, 'utf8'), 8 * 1024);
  const ok = await call(route, makePost(atLimit));
  assert.equal(ok.status, 200, '恰好 8 KiB 不是超限');
  assert.equal(ok.body.configured, true);
  const saved = JSON.parse(atLimit).token;
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, saved);

  const overLimit = tokenBodyOfSize(8 * 1024 + 1);
  const declared = await call(route, makePost(overLimit));
  assert.equal(declared.status, 413);
  assert.equal(declared.body.error, 'payload');
  assert.ok(!JSON.stringify(declared.body).includes('xxxxx'), '413 响应不得回显请求正文');
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, saved, '超限请求不得改动凭据');

  // 分块传输没有 Content-Length：只能按实际收到的字节判断。
  const chunked = await call(route, makePost(overLimit, { chunked: true }));
  assert.equal(chunked.status, 413);
  assert.equal(chunked.body.error, 'payload');
  assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, saved, '超限请求不得改动凭据');
});

test('/token：无效 JSON 返回 400，正文读取失败也返回 400 而不是 413', async () => {
  const { ctx, routes } = makeCtx({ provider: 'anthropic', refs: {} });
  const warnings = [];
  ctx.logger = { warn: (line) => warnings.push(String(line)) };
  apply(ctx);
  const route = routes.get('/api/deepseek-usage/token');

  const invalid = await call(route, makePost('{"provider":'));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'payload');

  // 流在读完前出错（模拟客户端中途断开）：不是超限，不能报 413。
  const broken = new Readable({ read() { this.destroy(new Error('socket hang up')); } });
  broken.method = 'POST';
  broken.url = '/api/deepseek-usage/token';
  broken.headers = { host: '127.0.0.1:64452', 'content-type': 'application/json' };
  const failed = await call(route, broken);
  assert.equal(failed.status, 400);
  assert.equal(failed.body.error, 'payload');
  assert.ok(!warnings.join('\n').includes('socket hang up'), '日志里不得出现异常原文');
});

/** 起一个真的 HTTP 服务把 /token 路由接上去：req 是真的 IncomingMessage。 */
async function withTokenServer(routes, fn) {
  const route = routes.get('/api/deepseek-usage/token');
  const server = http.createServer((req, res) => { void route.handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** 向真实服务 POST 一次；`chunked` 时不声明 Content-Length，按分块传输发送。 */
function httpPost(port, body, { chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: `127.0.0.1:${port}`, 'content-type': 'application/json', connection: 'close' };
    if (!chunked) headers['content-length'] = String(Buffer.byteLength(body, 'utf8'));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/deepseek-usage/token',
      method: 'POST',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text === '' ? undefined : JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (chunked) {
      const bytes = Buffer.from(body, 'utf8');
      const half = Math.ceil(bytes.length / 2);
      req.write(bytes.subarray(0, half));
      req.end(bytes.subarray(half));
    } else {
      req.end(body);
    }
  });
}

test('/token：真实 Node HTTP 请求——分块小正文保存成功，超限（含分块）413', async () => {
  const stored = {};
  const { ctx, routes } = makeCtx({ provider: 'anthropic', refs: {} });
  ctx.credentials.set = async (ref, value) => { stored[ref.name] = value; };
  ctx.credentials.unset = async (ref) => { delete stored[ref.name]; };
  apply(ctx);

  await withTokenServer(routes, async (port) => {
    // 分块传输的小正文：issue #7 里被误判成 413 的正是这类请求。
    const written = await httpPost(port, JSON.stringify({ provider: 'anthropic', token: 'sk-ant-oat01-real' }), { chunked: true });
    assert.equal(written.status, 200);
    assert.equal(written.body.configured, true);
    assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, 'sk-ant-oat01-real');

    const tooBig = tokenBodyOfSize(8 * 1024 + 1);
    const declared = await httpPost(port, tooBig);
    assert.equal(declared.status, 413, 'Content-Length 声明的超限正文应返回 413');
    assert.equal(declared.body.error, 'payload');

    const chunked = await httpPost(port, tooBig, { chunked: true });
    assert.equal(chunked.status, 413, '分块传输的超限正文也要按实际字节拒绝');

    const badJson = await httpPost(port, '{provider:');
    assert.equal(badJson.status, 400);
    assert.equal(stored.DSH_USAGE_CLAUDE_OAUTH_TOKEN, 'sk-ant-oat01-real', '失败请求不得改动凭据');
  });
});

test('上游异常不会把异常原文送到浏览器（多提供商路径）', async () => {
  resetFetch();
  fetchRoutes = {
    'moonshot.ai': async () => { throw new Error('connect ECONNREFUSED 10.0.0.7:443 (internal)'); },
  };
  // 换一个没用过的 Key：账户缓存按 provider + 引用 + Key 分桶，
  // 复用前一个用例的 Key 会命中它的成功读数。
  const { ctx, routes } = makeCtx({ provider: 'moonshotai', refs: { MOONSHOT_API_KEY: 'sk-network-failure' } });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.errors, ['账户接口无法连接']);
  assert.ok(!JSON.stringify(res.body).includes('10.0.0.7'), '异常原文不得进响应');
});



test('非 DeepSeek provider 的按量计费模型：路由返回单价与计费区间', async () => {
  resetFetch();

  // 全天一价的 provider：有单价、币种，tier.window 为 null，不带倒计时。
  const zai = makeCtx({ provider: 'zai', model: 'glm-4.6' });
  apply(zai.ctx);
  const flat = await call(zai.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(flat.body.tier.known, true, '表里的模型应计价');
  assert.equal(flat.body.tier.currency, 'USD');
  assert.equal(flat.body.tier.input, 0.6);
  assert.equal(flat.body.tier.window, null, '全天一价时没有区间');
  assert.equal(flat.body.next.at, null);
  assert.equal(flat.body.peak, false);

  // 有分时段计费的 provider：返回当前区间与下一次切换时刻。
  const gateway = makeCtx({ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' });
  apply(gateway.ctx);
  const windowed = await call(gateway.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(windowed.body.tier.known, true);
  assert.equal(windowed.body.tier.currency, 'USD');
  assert.ok(['peak', 'idle'].includes(windowed.body.tier.window), `应带区间，实际 ${windowed.body.tier.window}`);
  assert.equal(typeof windowed.body.next.at, 'number', '应带下一次切换时刻');
  assert.equal(windowed.body.peak, windowed.body.tier.window === 'peak', 'peak 与区间必须一致');

  // 两块表的模型都查不到时，和以前一样不计价。
  const unknown = makeCtx({ provider: 'zai', model: 'glm-9' });
  apply(unknown.ctx);
  const none = await call(unknown.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(none.body.tier.known, false);
});

// ---- provider 映射（第三方 provider 插件）---------------------------------

const OPENCODE_USAGE = () => new Response(JSON.stringify({
  usage: {
    rolling: { status: 'ok', percent: 20 },
    weekly: { status: 'ok', percent: 40 },
  },
}), { status: 200, headers: { 'content-type': 'application/json' } });

test('用户映射：第三方 provider 路由按映射的账户口径查询', async () => {
  resetFetch();
  fetchRoutes = { 'opencode.ai/inference/go/v1/usage': OPENCODE_USAGE() };
  const { ctx, routes } = makeCtx({
    provider: 'dsh-opencode-go',
    model: 'deepseek-v4.1-flash',
    refs: { OPENCODE_API_KEY: 'sk-alias-usage-1' },
  });
  apply(ctx, {
    providerAliases: [{ provider: 'dsh-opencode-go', capability: 'opencode-go', refs: ['OPENCODE_API_KEY'] }],
  });
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.id, 'dsh-opencode-go', '响应里的 id 保持原始路由 id');
  assert.equal(res.body.provider.kind, 'usage');
  assert.equal(res.body.provider.via, 'alias');
  assert.deepEqual(res.body.errors, []);
  assert.deepEqual(res.body.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.equal(res.body.usage.windows[0].percent, 20);
  assert.equal(res.body.pricing.provider, 'dsh-opencode-go');
  assert.equal(res.body.pricing.capability, 'opencode-go');
  assert.ok(
    upstreamCalls.some((url) => url.includes('opencode.ai/inference/go/v1/usage')),
    '应查询映射后的账户端点',
  );
});

/** GLM Coding Plan 的 quota 响应（BigModel / Z.ai 同一份结构）。 */
const ZAI_QUOTA = (limits, level = 'lite') => JSON.stringify({
  code: 200,
  msg: '操作成功',
  success: true,
  data: { level, limits },
});

test('Z.ai 国内 Coding Plan 路由：读套餐额度窗口，头是裸 Key，不再读按量余额', async () => {
  resetFetch();
  const seen = [];
  fetchRoutes = {
    '/api/monitor/usage/quota/limit': (url, init) => {
      seen.push({ url: String(url), headers: init.headers });
      return new Response(ZAI_QUOTA([
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1778753640304 },
        { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 100, currentValue: 4, remaining: 96, percentage: 4, nextResetTime: 1781345721976 },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    // 旧口径（按量余额）：这次请求不该碰它。
    '/api/biz/account/query-customer-account-report': new Response(JSON.stringify({ success: true, data: { balance: 42.5 } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }),
  };
  const { ctx, routes } = makeCtx({
    provider: 'zai-coding-cn',
    model: 'glm-5.4',
    refs: { ZAI_CODING_CN_API_KEY: 'id.secret' },
  });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.provider, {
    id: 'zai-coding-cn', displayName: 'Z.ai Coding Plan (CN)', kind: 'usage', reason: null, via: 'exact',
  });
  assert.equal(res.body.balance.total, null, '订阅制没有余额');
  assert.equal(res.body.usage.plan, 'GLM Coding Lite');
  assert.deepEqual(res.body.usage.windows, [
    { key: '5h', percent: 1, resetsAt: 1778753640304 },
    { key: 'mcp', percent: 4, resetsAt: 1781345721976 },
  ]);
  assert.deepEqual(res.body.errors, []);
  assert.equal(res.body.pricing.known, false, '订阅制没有 token 单价');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit');
  assert.equal(seen[0].headers.Authorization, 'id.secret', '与 ZCode 一致：发裸 Key');
  assert.equal(seen[0].headers['x-api-key'], undefined);
  assert.equal(
    upstreamCalls.some((url) => url.includes('query-customer-account-report')),
    false,
    '内置路由优先，不该再打按量余额接口',
  );
});

test('Z.ai 国内 Coding Plan 路由：旧配置里指向 zai 余额的映射不再生效', async () => {
  resetFetch();
  fetchRoutes = { '/api/monitor/usage/quota/limit': new Response(ZAI_QUOTA([{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 9 }]), {
    status: 200, headers: { 'content-type': 'application/json' },
  }) };
  const { ctx, routes } = makeCtx({
    provider: 'zai-coding-cn',
    model: 'glm-5.4',
    refs: { ZAI_CODING_CN_API_KEY: 'id.secret-legacy' },
  });
  apply(ctx, { providerAliases: [{ provider: 'zai-coding-cn', capability: 'zai', refs: [] }] });
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.via, 'exact');
  assert.equal(res.body.provider.kind, 'usage');
  assert.deepEqual(res.body.usage.windows.map((w) => w.key), ['5h']);
  assert.deepEqual(res.body.errors, []);
});

test('Z.ai Coding Plan：没套餐与没配 Key 各给对应的文案', async () => {
  resetFetch();
  // 两次请求（中/英）都要读到响应体：桩每次给一个新的 Response，不能复用同一个。
  const noPlanBody = () => JSON.stringify({ code: 400, msg: '当前用户不存在 Coding Plan', success: false });
  fetchRoutes = {
    'open.bigmodel.cn': () => new Response(noPlanBody(), { status: 200, headers: { 'content-type': 'application/json' } }),
    'bigmodel.cn/api/monitor': () => new Response(noPlanBody(), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const noPlan = makeCtx({ provider: 'zai-coding-cn', model: 'glm-5.4', refs: { ZAI_CODING_CN_API_KEY: 'id.secret-noplan' } });
  apply(noPlan.ctx);
  const res = await call(noPlan.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'usage');
  assert.equal(res.body.usage, null);
  assert.deepEqual(res.body.errors, ['当前 API Key 没有有效的 Coding Plan']);

  // 英文界面。
  const en = await call(noPlan.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }, '/api/deepseek-usage?lang=en'));
  assert.deepEqual(en.body.errors, ['This API key has no active Coding Plan']);
  assert.equal(upstreamCalls.length, 2, '中英各请求一次，noPlan 不触发 fallback');

  resetFetch();
  const noKey = makeCtx({ provider: 'zai-coding-cn', model: 'glm-5.4', refs: {} });
  apply(noKey.ctx);
  const missing = await call(noKey.routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.deepEqual(missing.body.errors, ['未配置 ZAI_CODING_CN_API_KEY']);
  assert.equal(upstreamCalls.length, 0, '没有 Key 不该打上游');
});

test('没有映射时第三方 provider 仍显示不支持，不猜端点', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' });
  apply(ctx);
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'none');
  assert.equal(res.body.provider.via, 'none');
  assert.deepEqual(res.body.errors, ['当前插件不支持 dsh-opencode-go']);
  assert.equal(upstreamCalls.length, 0, '未识别的 provider 不该打任何上游');
});

test('映射没写 refs 时按派生引用提示该配哪一个', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({ provider: 'dsh-opencode-go', refs: {} });
  apply(ctx, { providerAliases: [{ provider: 'dsh-opencode-go', capability: 'opencode-go' }] });
  const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.body.provider.kind, 'usage');
  assert.deepEqual(res.body.errors, ['未配置 DSH_OPENCODE_GO_API_KEY']);
  assert.equal(upstreamCalls.length, 0);
});

test('/accounts：已映射的路由不再列为未识别', async () => {
  resetFetch();
  const { ctx, routes } = makeCtx({
    provider: 'deepseek-official',
    registered: [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'dsh-opencode-go', name: 'DSH OpenCode Go' },
    ],
  });
  apply(ctx, {
    providerAliases: [{ provider: 'dsh-opencode-go', capability: 'opencode-go', refs: ['OPENCODE_API_KEY'] }],
  });
  const res = await call(routes.get('/api/deepseek-usage/accounts'), makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(res.status, 200);
  assert.equal(upstreamCalls.length, 0, '插件页元数据不查上游');
  assert.deepEqual(res.body.unmapped, [], '已映射的路由不再是未识别路由');
});


test('volatile 配置就地更新后，下一次请求立即使用新映射（无需重启/重跑 apply）', async () => {
  resetFetch();
  fetchRoutes = { 'opencode.ai/inference/go/v1/usage': OPENCODE_USAGE() };
  // 复刻 cordis-plugin-loader 的 _commitVolatile：配置对象不变、引用里的值原地更新，
  // apply 不会重跑。解析器若在 apply 时拍快照，这里第二次请求仍会返回「不支持」。
  let value = [];
  const config = { providerAliases: { get: () => value } };
  const { ctx, routes } = makeCtx({
    provider: 'dsh-opencode-go',
    refs: { OPENCODE_API_KEY: 'sk-volatile-1' },
  });
  apply(ctx, config);
  const route = routes.get('/api/deepseek-usage');

  const before = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(before.body.provider.kind, 'none');

  value = [{ provider: 'dsh-opencode-go', capability: 'opencode-go', refs: ['OPENCODE_API_KEY'] }];
  const after = await call(route, makeReq({ host: '127.0.0.1:64452' }));
  assert.equal(after.body.provider.kind, 'usage');
  assert.equal(after.body.provider.via, 'alias');
  assert.deepEqual(after.body.errors, []);
});

test('lang 参数：只有中文标签用中文，其它语言与缺省都用英文', async () => {
  const cases = [
    ['/api/deepseek-usage?lang=zh', '未配置 DEEPSEEK_API_KEY'],
    ['/api/deepseek-usage?lang=zh-CN', '未配置 DEEPSEEK_API_KEY'],
    ['/api/deepseek-usage?lang=en', 'DEEPSEEK_API_KEY is not configured'],
    ['/api/deepseek-usage?lang=ja', 'DEEPSEEK_API_KEY is not configured'],
    ['/api/deepseek-usage', 'DEEPSEEK_API_KEY is not configured'],
  ];
  for (const [url, expected] of cases) {
    const { ctx, routes } = makeCtx({ key: null });
    apply(ctx);
    const res = await call(routes.get('/api/deepseek-usage'), makeReq({ host: '127.0.0.1:64452' }, url));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.errors, [expected], url);
  }
});
