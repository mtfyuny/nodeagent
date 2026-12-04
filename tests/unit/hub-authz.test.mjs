import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nodeAllowed,
  nodeMatches,
  nodeMayRegister,
  resolveToken,
  visibleNodes,
} from '../../apps/hub/dist/authz.js';

const cfg = {
  node_id: 'hub_01',
  host: '0.0.0.0',
  port: 9443,
  token: 'master-token',
  log_level: 'warn',
  tokens: [
    { value: 'owner-token', name: 'owner', allow_nodes: ['*'] },
    { value: 'ci-token', name: 'ci', allow_nodes: ['win_build_*'] },
    { value: 'guest-token', name: 'guest', allow_nodes: ['*'], deny_nodes: ['win_prod'] },
    { value: 'roll-*', name: 'rolling', allow_nodes: ['win_a'] },
  ],
  node_allowlist: ['win_*', 'mac_a'],
};

test('令牌：顶层 token 视为主令牌（放行全部，向后兼容）', () => {
  const t = resolveToken(cfg, 'master-token');
  assert.ok(t);
  assert.equal(t.isMaster, true);
  assert.equal(nodeAllowed(t, '任意设备').allowed, true);
});

test('令牌：未知令牌解析失败', () => {
  assert.equal(resolveToken(cfg, 'nope'), null);
  assert.equal(resolveToken(cfg, undefined), null);
  assert.equal(resolveToken(cfg, ''), null);
});

test('令牌：前缀式滚动令牌按前缀匹配', () => {
  const t = resolveToken(cfg, 'roll-2026-09');
  assert.ok(t);
  assert.equal(t.name, 'rolling');
  assert.equal(nodeAllowed(t, 'win_a').allowed, true);
  assert.equal(nodeAllowed(t, 'win_b').allowed, false, '白名单外应拒绝');
});

test('设备授权：deny 优先于 allow', () => {
  const guest = resolveToken(cfg, 'guest-token');
  assert.equal(nodeAllowed(guest, 'win_prod').allowed, false, '黑名单优先');
  assert.equal(nodeAllowed(guest, 'win_other').allowed, true);
});

test('设备授权：glob 白名单 + 默认拒绝', () => {
  const ci = resolveToken(cfg, 'ci-token');
  assert.equal(nodeAllowed(ci, 'win_build_01').allowed, true);
  assert.equal(nodeAllowed(ci, 'win_build_99').allowed, true);
  assert.equal(nodeAllowed(ci, 'win_prod').allowed, false);
  const r = nodeAllowed(ci, 'win_prod');
  assert.match(r.reason, /未被授权/);
});

test('设备授权：未配置 allow_nodes 时默认放行全部', () => {
  const c2 = { ...cfg, tokens: [{ value: 'plain', name: 'plain' }] };
  const t = resolveToken(c2, 'plain');
  assert.equal(nodeAllowed(t, 'any_node').allowed, true);
});

test('注册准入：node_allowlist 非空时按 glob 过滤', () => {
  assert.equal(nodeMayRegister(cfg, 'win_x').allowed, true);
  assert.equal(nodeMayRegister(cfg, 'mac_a').allowed, true);
  assert.equal(nodeMayRegister(cfg, 'mac_b').allowed, false);
  assert.equal(nodeMayRegister(cfg, 'attacker_node').allowed, false);
});

test('注册准入：未配置白名单时放行（兼容旧配置）', () => {
  const legacy = { ...cfg, node_allowlist: undefined };
  assert.equal(nodeMayRegister(legacy, 'anything').allowed, true);
});

test('列表可见性：只展示被授权的设备', () => {
  const ci = resolveToken(cfg, 'ci-token');
  const all = [
    { node_id: 'win_build_01' },
    { node_id: 'win_prod' },
    { node_id: 'win_build_02' },
  ];
  assert.deepEqual(
    visibleNodes(ci, all).map((x) => x.node_id),
    ['win_build_01', 'win_build_02'],
  );
});

// —— 恒定时比较的边界（equalsConstantTime 为私有，只从 resolveToken 外部按语义钉住）——
// 目的：证明「改成 timingSafeEqual 之后判定结果与 `===` 完全一致」，防止出现
//       「长度不等直接放过」或「前缀永远命中」这类方向性回归。
test('恒定时比较：长度不等必须为 false（不得因长度分支放行）', () => {
  assert.equal(resolveToken(cfg, 'owner-toke'), null, '短一字节');
  assert.equal(resolveToken(cfg, 'owner-tokenX'), null, '长一字节');
  assert.equal(resolveToken(cfg, 'owner-token-extra-very-long'), null);
  assert.equal(resolveToken(cfg, 'm'), null, '极短');
});

test('恒定时比较：差一字节必须为 false（逐位正确也没用）', () => {
  assert.equal(resolveToken(cfg, 'owner-tokeN'), null, '末位不同');
  assert.equal(resolveToken(cfg, 'Owner-token'), null, '首位大小写不同');
  assert.equal(resolveToken(cfg, 'master-tokeN'), null, '主令牌末位不同');
});

test('恒定时比较：正确令牌仍返回身份（防"全拒绝"式回归）', () => {
  assert.equal(resolveToken(cfg, 'owner-token')?.name, 'owner');
  assert.equal(resolveToken(cfg, 'ci-token')?.name, 'ci');
  assert.equal(resolveToken(cfg, 'guest-token')?.name, 'guest');
  assert.equal(resolveToken(cfg, 'master-token')?.isMaster, true);
});

test('恒定时比较：前缀式令牌不因缩短比较而过度放行', () => {
  // 配置为 roll-*，即前缀 "roll-"（5 字节）
  assert.equal(resolveToken(cfg, 'roll-')?.name, 'rolling', '恰好等于前缀应命中');
  assert.equal(resolveToken(cfg, 'roll')?.name, undefined, '少一横杠不得命中');
  assert.equal(resolveToken(cfg, 'rol-2026')?.name, undefined, '前缀本身错一位不得命中');
  assert.equal(resolveToken(cfg, 'xroll-2026')?.name, undefined, '前缀必须从首位开始');
  // 收紧：以上三条必须真的解析失败，而非"返回了 name 为 undefined 的对象"
  assert.equal(resolveToken(cfg, 'roll'), null);
  assert.equal(resolveToken(cfg, 'rol-2026'), null);
  assert.equal(resolveToken(cfg, 'xroll-2026'), null);
});

test('nodeMatches：glob 语义与转义（点号不被当通配）', () => {
  assert.equal(nodeMatches('*', 'x'), true);
  assert.equal(nodeMatches('win*', 'win_a'), true);
  assert.equal(nodeMatches('win_a', 'win_a'), true);
  assert.equal(nodeMatches('win_a', 'win_b'), false);
  // '.' 应被转义为字面量
  assert.equal(nodeMatches('a.b', 'axb'), false);
  assert.equal(nodeMatches('a.b', 'a.b'), true);
});
