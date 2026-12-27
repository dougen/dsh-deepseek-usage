// 宿主按 peerDependencies 判断兼容版本：声明里漏掉当前 DSH 线，整个插件会被跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('DSH 宿主依赖声明覆盖 0.4 并保留 0.3', () => {
  for (const name of ['@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-host-webserver']) {
    const ranges = manifest.peerDependencies[name].split('||').map((part) => part.trim());
    assert.ok(ranges.includes('^0.3.0-rc.1'), `${name} 应保留 0.3.x 支持`);
    assert.ok(ranges.includes('^0.4.0-rc.1'), `${name} 应接受 DSH 0.4.0-rc.1 及 0.4 正式版`);
  }
});
