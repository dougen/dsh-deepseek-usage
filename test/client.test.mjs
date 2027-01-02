// 浏览器侧的确定性断言：缺失值语义、倒计时、币种、假期集合、峰谷规则。
// 加载真实的 lib/client.js（stub loader + 桩 React），不模拟计时器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// ---- 极简 React 桩：只提供 useState / useEffect / useCallback / useRef / useMemo ----
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (init) => ({ current: init }),
  useMemo: (fn) => fn(),
  useSyncExternalStore: (_sub, snap) => snap(),
};

const win = { __ModuleLoader__: { load: (def) => { win.__def = def; } } };
new Function('window', 'require', source)(win, (id) => (id === 'react' ? reactStub : {}));
const mod = win.__def.factory((id) => (id === 'react' ? reactStub : {}));
const I = mod.__internals;

const at = (iso) => Date.parse(iso);

test('缺失的金额显示占位符而不是 0', () => {
  assert.equal(I.money(null), '—');
  assert.equal(I.money(undefined), '—');
  assert.equal(I.money(''), '—');
  assert.equal(I.fmtPrice(null), '—');
  assert.equal(I.fmtPrice(undefined), '—');
  assert.equal(I.fmtPrice(''), '—');
});

test('真正的 0 仍然显示 0', () => {
  assert.equal(I.money(0), '0.00');
  assert.equal(I.fmtPrice(0), '0');
});

test('金额与单价按既有格式显示', () => {
  assert.equal(I.money(12.345), '12.35');
  assert.equal(I.money(1234.5), '1234.50');
  assert.equal(I.fmtPrice(0.04), '0.04');
  assert.equal(I.fmtPrice(8), '8');
  assert.equal(I.fmtPrice(2.5), '2.5');
});

test('币种映射到符号，未知币种显示代码', () => {
  assert.equal(I.currencySymbol('CNY'), '¥');
  assert.equal(I.currencySymbol('USD'), '$');
  assert.equal(I.currencySymbol('EUR'), '€');
  assert.equal(I.currencySymbol('JPY'), '¥');
  assert.equal(I.currencySymbol('HKD'), 'HKD ');
  assert.equal(I.currencySymbol(null), '¥');
});

test('放假日期集合：闭区间展开，非法日期被跳过', () => {
  const days = I.expandHolidayRanges([
    ['2026-10-01', '2026-10-07'],
    ['2027-02-30', '2027-03-02'], // 非法日期：不得滚动成 03-02
  ]);
  assert.equal(days.has('2026-10-01'), true);
  assert.equal(days.has('2026-10-07'), true);
  assert.equal(days.has('2026-10-08'), false);
  assert.equal(days.has('2027-02-28'), false);
  assert.equal(days.has('2027-03-02'), false);
});

test('放假日期集合是实例级的：两个实例互不覆盖', () => {
  // 组件各自持有自己的集合：宿主返回的表只影响那一个实例。
  const a = I.expandHolidayRanges([['2026-10-01', '2026-10-07']]);
  const b = I.expandHolidayRanges([['2026-01-01', '2026-01-03']]);
  assert.equal(a.has('2026-10-01'), true);
  assert.equal(a.has('2026-01-01'), false);
  assert.equal(b.has('2026-01-01'), true);
  assert.equal(b.has('2026-10-01'), false);
});

test('峰谷：法定节假日与周末空闲，工作日高峰', () => {
  const days = I.expandHolidayRanges([['2026-10-01', '2026-10-07']]);
  assert.equal(I.isPeak(at('2026-10-08T10:00:00+08:00'), days), true);
  assert.equal(I.isPeak(at('2026-10-01T10:00:00+08:00'), days), false, '国庆');
  assert.equal(I.isPeak(at('2026-10-10T10:00:00+08:00'), days), false, '周六');
  assert.equal(I.isPeak(at('2026-10-11T10:00:00+08:00'), days), false, '周日');
});

test('内置镜像表覆盖 2027 年节假日', () => {
  assert.equal(I.isPeak(at('2027-02-08T10:00:00+08:00')), false, '春节');
  assert.equal(I.isPeak(at('2027-06-09T10:00:00+08:00')), false, '端午');
  assert.equal(I.isPeak(at('2027-09-15T10:00:00+08:00')), false, '中秋');
  assert.equal(I.isPeak(at('2027-10-04T10:00:00+08:00')), false, '国庆');
  assert.equal(I.isPeak(at('2027-10-08T10:00:00+08:00')), true, '国庆后首个工作日');
  const n = I.nextChange(at('2027-02-04T18:00:00+08:00'));
  assert.equal(new Date(n.at).toISOString(), '2027-02-15T01:00:00.000Z', '春节后首个工作日 09:00');
});

test('峰谷窗口按北京时间判定', () => {
  const days = I.expandHolidayRanges([]);
  const day = (hhmm) => at(`2026-10-22T${hhmm}:00+08:00`);
  assert.equal(I.isPeak(day('08:59'), days), false);
  assert.equal(I.isPeak(day('09:00'), days), true);
  assert.equal(I.isPeak(day('11:59'), days), true);
  assert.equal(I.isPeak(day('12:00'), days), false);
  assert.equal(I.isPeak(day('13:59'), days), false);
  assert.equal(I.isPeak(day('14:00'), days), true);
  assert.equal(I.isPeak(day('17:59'), days), true);
  assert.equal(I.isPeak(day('18:00'), days), false);
});

test('倒计时落在精确的整点边界上', () => {
  const days = I.expandHolidayRanges([]);
  const n = nextChangeOf(days);
  assert.equal(new Date(n.at).toISOString(), '2026-10-22T04:00:00.000Z', '12:00 切出高峰');
  assert.equal(n.peak, false);
  const n2 = I.nextChange(at('2026-10-22T12:00:00+08:00'), days);
  assert.equal(new Date(n2.at).toISOString(), '2026-10-22T06:00:00.000Z', '14:00 切入高峰');
  assert.equal(n2.peak, true);
});

// ---- 多提供商账户读数 -----------------------------------------------------

/** 账户读数的窗口标签需要一个本地化函数；测试用恒等函数。 */
const t = (k) => k;

test('余额形态：币种符号 + 金额', () => {
  const lead = I.accountLead('balance', { balance: { total: 12.34, currency: 'CNY' } }, t);
  assert.equal(lead.symbol, '¥');
  assert.equal(lead.value, '12.34');
  const usd = I.accountLead('balance', { balance: { total: 49.58894, currency: 'USD' } }, t);
  assert.equal(usd.symbol, '$');
  assert.equal(usd.value, '49.59');
});

test('账户额度不套用人民币符号，较小的正数也不能显示为零', () => {
  for (const [total, value] of [[0, '0'], [0.001, '0.001'], [null, '—']]) {
    const lead = I.accountLead('balance', { balance: { total, currency: 'credits' } }, t);
    assert.equal(lead.symbol, 'currency.credits');
    assert.equal(lead.value, value);
  }
});

test('订阅用量形态：取最紧窗口的百分比', () => {
  const account = {
    usage: {
      windows: [
        { key: '5h', percent: 4, resetsAt: null },
        { key: '7d', percent: 34, resetsAt: null },
        { key: '30d', percent: 12, resetsAt: null },
      ],
    },
  };
  const lead = I.accountLead('usage', account, t);
  assert.equal(lead.symbol, 'accounts.window.7d', '符号位是窗口标签的 key（由界面本地化）');
  assert.equal(lead.value, '34%');
});

test('订阅用量：没有窗口或读数缺失时是占位符', () => {
  assert.equal(I.accountLead('usage', { usage: { windows: [] } }, t).value, '—');
  assert.equal(I.accountLead('usage', null, t).value, '—');
  // 百分比不是数字时不当成 0。
  const bad = I.accountLead('usage', { usage: { windows: [{ key: '5h', percent: null }] } }, t);
  assert.equal(bad.value, '—');
});

test('不可查的 provider：符号与数值都是占位符', () => {
  const lead = I.accountLead('none', { balance: { total: 99, currency: 'CNY' } }, t);
  assert.equal(lead.symbol, '');
  assert.equal(lead.value, '—', 'none 形态不得显示任何数字');
});

test('百分比：null 是占位符，真 0 是 0%', () => {
  assert.equal(I.percentText(null), '—');
  assert.equal(I.percentText(undefined), '—');
  assert.equal(I.percentText(''), '—');
  assert.equal(I.percentText('n/a'), '—');
  assert.equal(I.percentText(0), '0%');
  assert.equal(I.percentText(23.4), '23%');
  assert.equal(I.percentText(99.6), '100%');
});

// ---- 多窗口卡片（订阅用量档位）--------------------------------------------

/** 与 lib/client.js 词典同口径的标签函数（中文）。 */
const labels = (k) => ({
  'accounts.window.5h': '5 小时',
  'accounts.window.7d': '7 天',
  'accounts.window.7d-opus': 'Opus 7 天',
  'accounts.window.30d': '30 天',
  'accounts.window.mcp': 'MCP / 工具（月）',
  'accounts.window.cycle': '当前周期',
}[k] ?? k);

/** 英文词典。 */
const enLabels = (k) => ({
  'accounts.window.5h': '5-hour',
  'accounts.window.7d': '7-day',
  'accounts.window.7d-opus': 'Opus 7-day',
  'accounts.window.30d': '30-day',
  'accounts.window.mcp': 'MCP / tools (monthly)',
  'accounts.window.cycle': 'Current cycle',
}[k] ?? k);

test('用量窗口：按固定档位顺序排列，保留全部档位', () => {
  const rows = I.usageWindows({
    usage: {
      windows: [
        { key: '30d', percent: 58, resetsAt: 1000 },
        { key: '5h', percent: 1, resetsAt: 2000 },
        { key: '7d', percent: 24, resetsAt: 3000 },
        { key: '7d-opus', percent: 91, resetsAt: 4000 },
      ],
    },
  });
  assert.deepEqual(rows.map((w) => w.key), ['5h', '7d', '7d-opus', '30d']);
  assert.deepEqual(rows.map((w) => w.percent), [1, 24, 91, 58]);
  assert.equal(rows[0].resetsAt, 2000);
});

test('用量窗口：缺失/非法百分比不画，重复 key 取更高的那条', () => {
  const rows = I.usageWindows({
    usage: {
      windows: [
        { key: '5h', percent: null },
        { key: '7d', percent: 'n/a' },
        { key: '30d', percent: 12 },
        { key: '30d', percent: 40, resetsAt: 5000 },
      ],
    },
  });
  assert.deepEqual(rows.map((w) => w.key), ['30d']);
  assert.equal(rows[0].percent, 40);
  assert.equal(rows[0].resetsAt, 5000);
  // 没有 windows 或没有 usage 时返回空数组，由卡片回退到兜底行。
  assert.deepEqual(I.usageWindows(null), []);
  assert.deepEqual(I.usageWindows({ usage: { windows: [] } }), []);
});

test('用量窗口标签：词典优先，通用时长按语言拼，未知 key 原样显示', () => {
  assert.equal(I.windowLabel(labels, '5h', 'zh'), '5 小时');
  assert.equal(I.windowLabel(enLabels, '5h', 'en'), '5-hour');
  assert.equal(I.windowLabel(labels, '7d-opus', 'zh'), 'Opus 7 天');
  assert.equal(I.windowLabel(labels, '1h', 'zh'), '1 小时');
  assert.equal(I.windowLabel(labels, '3d', 'en'), '3-day');
  assert.equal(I.windowLabel(labels, 'weird', 'zh'), 'weird');
});

test('周期徽章：统一英文缩写，未知时长按通用格式，完全未知原样大写', () => {
  assert.equal(I.windowBadge('5h'), '5H');
  assert.equal(I.windowBadge('7d'), '7D');
  assert.equal(I.windowBadge('30d'), '1M');
  assert.equal(I.windowBadge('7d-opus'), 'OPUS');
  assert.equal(I.windowBadge('cycle'), 'CYCLE');
  assert.equal(I.windowBadge('1h'), '1H');
  assert.equal(I.windowBadge('14d'), '14D');
  assert.equal(I.windowBadge('weird'), 'WEIRD');
});

test('用量窗口悬浮说明：已用百分比 + 重置剩余时间', () => {
  const soon = Date.now() + 2 * 3600_000 + 5 * 60_000;
  const zh = I.windowHint({ key: '5h', percent: 12, resetsAt: soon }, labels, 'zh');
  assert.match(zh, /^5 小时：已用 12%/);
  assert.match(zh, /后重置$/);
  const en = I.windowHint({ key: '5h', percent: 12, resetsAt: soon }, enLabels, 'en');
  assert.match(en, /^5-hour: 12% used, resets in /);
  // 没有重置时间（或已经过了）时只讲已用，不编一个倒计时。
  assert.equal(I.windowHint({ key: '7d', percent: 34, resetsAt: null }, labels, 'zh'), '7 天：已用 34%');
  assert.equal(I.windowHint({ key: '7d', percent: 34, resetsAt: 1 }, enLabels, 'en'), '7-day: 34% used');
});

test('GLM Coding Plan：MCP 工具月额度单独成档，排在月度档之后、周期之前，真实词典里有标签', () => {
  const rows = I.usageWindows({
    usage: {
      plan: 'GLM Coding Lite',
      windows: [
        { key: 'mcp', percent: 3, resetsAt: 5000 },
        { key: '30d', percent: 20, resetsAt: 6000 },
        { key: '7d', percent: 34, resetsAt: 3000 },
        { key: '5h', percent: 1, resetsAt: 2000 },
        { key: 'cycle', percent: 99, resetsAt: 7000 },
      ],
    },
  });
  assert.deepEqual(rows.map((w) => w.key), ['5h', '7d', '30d', 'mcp', 'cycle']);
  assert.equal(I.windowLabel(labels, 'mcp', 'zh'), 'MCP / 工具（月）');
  assert.equal(I.windowLabel(enLabels, 'mcp', 'en'), 'MCP / tools (monthly)');
  assert.equal(I.windowBadge('mcp'), 'MCP');
  assert.match(I.windowHint({ key: 'mcp', percent: 3, resetsAt: null }, labels, 'zh'), /^MCP \/ 工具（月）：已用 3%/);
  // lib/client.js 内置的 ZH / EN 词典必须带这一条，否则卡片上会直接显示 key。
  assert.match(source, /"accounts\.window\.mcp": "MCP \/ 工具（月）"/);
  assert.match(source, /"accounts\.window\.mcp": "MCP \/ tools \(monthly\)"/);
});

test('用量比例：夹在 0–1', () => {
  assert.equal(I.usageRatio(-5), 0);
  assert.equal(I.usageRatio(42.5), 0.425);
  assert.equal(I.usageRatio(180), 1);
});

test('剩余额度颜色：已用 <80% 绿色，≥80% 红色', () => {
  const green = I.remainingColor(0);
  assert.equal(I.remainingColor(79.9), green);
  const red = I.remainingColor(80);
  assert.notEqual(red, green);
  assert.equal(I.remainingColor(100), red);
  assert.equal(I.remainingColor(120), red);
  // 两种颜色都是降低饱和度后的强调色，不是主题 state 色的原值。
  assert.match(green, /^color-mix\(in srgb, var\(--dsw-alias-state-success-primary/);
  assert.match(red, /^color-mix\(in srgb, var\(--dsw-alias-state-error-primary/);
});

test('设置页：配置值 ↔ 草稿行，引用文本按 token 解析', () => {
  assert.deepEqual(
    I.aliasDraftOf({ providerAliases: [{ provider: 'dsh-opencode-go', capability: 'opencode-go', refs: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'] }] }),
    [{ provider: 'dsh-opencode-go', capability: 'opencode-go', refsText: 'OPENCODE_API_KEY, OPENCODE_GO_API_KEY' }],
  );
  assert.deepEqual(I.aliasDraftOf(null), []);
  assert.deepEqual(I.aliasDraftOf({ providerAliases: 'bad' }), []);
  assert.deepEqual(I.parseRefs('OPENCODE_API_KEY, FOO_BAR'), ['OPENCODE_API_KEY', 'FOO_BAR']);
  // 非环境变量形态的 token 直接丢弃，与宿主侧校验一致。
  assert.deepEqual(I.parseRefs('bad-ref 123, OK'), ['OK']);
  assert.deepEqual(I.parseRefs(''), []);
});

function nextChangeOf(days) {
  return I.nextChange(at('2026-10-22T11:00:00+08:00'), days);
}

test('DSH 语言 → 插件语言：中文前缀用中文，其它一律英文', () => {
  assert.equal(I.uiLang('zh'), 'zh');
  assert.equal(I.uiLang('zh-CN'), 'zh');
  assert.equal(I.uiLang('zh-Hans'), 'zh');
  assert.equal(I.uiLang('ZH'), 'zh');
  assert.equal(I.uiLang('en'), 'en');
  assert.equal(I.uiLang('en-US'), 'en');
  assert.equal(I.uiLang('ja'), 'en');
  assert.equal(I.uiLang('de'), 'en');
  assert.equal(I.uiLang(''), 'en');
  assert.equal(I.uiLang(undefined), 'en');
});
