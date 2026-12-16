'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function env() {
  const context = vm.createContext({ URL, URLSearchParams, TextDecoder, atob, AbortSignal, chrome: { runtime: {} } });
  for (const file of ['lib/js-yaml.min.js', 'options/subscription.js', 'options/sites.js', 'options/routing.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  return { ...vm.runInContext('({ Subscription, Routing })', context), context };
}

const sample = 'socks5://node.example:1080#%E9%A6%99%E6%B8%AF';
const base64 = text => Buffer.from(text).toString('base64url');

test('Base64 订阅支持中文名、IPv6、去重和坏行隔离', () => {
  const { Subscription } = env();
  const nodes = Subscription.parse(base64([sample, 'broken', sample, 'https://[::1]:8443#IPv6', 'ss://%%%'].join('\n')));
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].name, '香港');
  assert.equal(nodes[1].host, '[::1]');
  assert.equal(nodes[1].port, 8443);
});

test('Clash 与 JSON 只保留节点摘要，区分代理协议及认证要求', () => {
  const { Subscription } = env();
  const nodes = Subscription.parse(`proxies:
  - { name: Test, type: http, tls: true, server: test.example, port: 443 }
  - name: "加密 #1"
    type: trojan
    server: example.org
    port: 888
    password: secret
  - { name: Test2, type: socks5, server: socks.example, port: 1080, username: secret }
proxy-groups:
  - { name: proxies, type: select }`);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].type, 'https');
  assert.ok(nodes[0].supported);
  assert.equal(nodes[1].name, '加密 #1');
  assert.ok(!nodes[1].supported && !nodes[2].supported);
  assert.ok(!JSON.stringify(nodes).includes('secret'));
  const json = Subscription.parse('{"proxies":[{"type":"http","server":"test.example","port":3128}]}');
  assert.equal(json[0].port, 3128);
});

test('VMess、SS、VLESS、带认证代理只展示，凭据不进入 PAC 和存储', () => {
  const { Subscription, Routing } = env();
  const nodes = Subscription.parse([
    'vmess://' + base64('{"ps":"节点","add":"foo.example","port":"443","id":"secret"}'),
    'ss://' + base64('aes-128-gcm:secret@foo.example:1234') + '#SS',
    'vless://secret@foo.example:1234?type=ws#VLESS',
    'http://user:secret@foo.example:80'
  ].join('\n'));
  assert.equal(nodes.length, 4);
  assert.ok(!JSON.stringify(nodes).includes('secret'));
  for (const node of nodes) assert.throws(() => Routing.pac(node));
});

test('端口、服务器和协议严格校验，节点名称不成为脚本', () => {
  const { Subscription, Routing } = env();
  for (const host of ['a;DIRECT', 'a"b', 'bad host', 'a/b', 'a@b', 'x:8', 'a\\b', 'a\nb', '']) {
    assert.equal(Subscription.endpoint(host, 80), null, host);
  }
  for (const port of [0, -1, 65536, 12.5, '1;DIRECT']) assert.equal(Subscription.endpoint('example.org', port), null);
  assert.equal(Subscription.parse('https://example.org/subscription/secret').length, 0);
  const node = Subscription.parse('http://proxy.example:80#evil%22%3Balert(1)')[0];
  assert.ok(!Routing.pac(node, {mode:'direct'}).includes('alert'));
  assert.throws(() => Routing.pac({ ...node, type: '__proto__' }));
  assert.throws(() => Routing.pac({ ...node, host: 'host; DIRECT' }));
});

test('PAC 覆盖论坛、Connect 和静态资源的完整域名，排除相似域名', () => {
  const { Subscription, Routing } = env();
  for (const [scheme, prefix] of Object.entries({http:'PROXY',https:'HTTPS',socks4:'SOCKS4',socks5:'SOCKS5'})) {
    const node = Subscription.parse(scheme + '://node.example:8080')[0];
    const route = vm.runInNewContext(Routing.pac(node, {mode: 'direct'}) + '\nFindProxyForURL');
    for (const host of ['linux.do', 'LINUX.DO.', 'connect.linux.do', 'A.B.LINUX.DO.', 'ldstatic.com', 'cdn3.ldstatic.com', 'CDN.X.LDSTATIC.COM.']) {
      assert.equal(route('', host), prefix + ' node.example:8080');
    }
    for (const host of ['evillinux.do', 'notldstatic.com', 'cdn3.ldstatic.com.example', 'linux.do.example', 'idcflare.com', 'example.org', 'localhost']) {
      assert.equal(route('', host), 'DIRECT');
    }
  }
});

test('仅申请订阅域名，成功和失败都归还临时权限，拒绝重定向与 Cookie', async () => {
  const { Subscription, context } = env();
  const events = [];
  const permissions = {
    contains: async () => false,
    request: async permission => { events.push(permission.origins[0]); return true; },
    remove: async permission => events.push('remove ' + permission.origins[0])
  };
  const url = 'https://sub.example:9443/path?token=secret';
  context.fetch = async (address, init) => {
    assert.equal(address, url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
    return new Response(sample);
  };
  assert.equal((await Subscription.download(url, permissions)).length, 1);
  context.fetch = async () => new Response('error', { status: 403 });
  await assert.rejects(Subscription.download(url, permissions), /403/);
  assert.deepEqual(events, ['https://sub.example/*', 'remove https://sub.example/*',
    'https://sub.example/*', 'remove https://sub.example/*']);
  permissions.contains = async () => true;
  context.fetch = async () => new Response(new Uint8Array(2097153));
  await assert.rejects(Subscription.download(url, permissions), /2 MiB/);
  assert.equal(events.length, 4);
});

test('禁止明文订阅、通配符、URL 内嵌凭据和未经授权的拉取', async () => {
  const { Subscription, context } = env();
  context.fetch = () => assert.fail('不应发起请求');
  const permissions = { contains: async () => false, request: async () => false };
  for (const url of ['http://a.test/', 'https://*.example/', 'https://a:b@sub.example/', 'file:///tmp/sub']) {
    await assert.rejects(Subscription.download(url, permissions), /HTTPS/);
  }
  await assert.rejects(Subscription.download('https://a.test/', permissions), /权限/);
});

test('只修改普通窗口，拒绝覆盖已有代理，支持切换并恢复', async () => {
  const { Subscription, Routing, context } = env();
  const initial = { levelOfControl: 'controllable_by_this_extension', value: { mode: 'direct' } };
  let current = initial;
  context.chrome.proxy = { settings: {
    get: (_, cb) => cb(current),
    set: ({scope, value}, cb) => {
      assert.equal(scope, 'regular_only');
      assert.equal(value.mode, 'pac_script');
      assert.ok(value.pacScript.mandatory);
      current = { levelOfControl: 'controlled_by_this_extension', value };
      cb();
    },
    clear: ({scope}, cb) => { assert.equal(scope, 'regular_only'); current = initial; cb(); }
  }};
  const node = Subscription.parse(sample)[0];
  await Routing.apply(node);
  assert.equal((await Routing.status()).active, 'SOCKS5 node.example:1080');
  await Routing.apply({ ...node, port: 8888 });
  assert.equal((await Routing.status()).active, 'SOCKS5 node.example:8888');
  await Routing.clear();
  assert.equal(current, initial);
  for (const other of [{...initial, levelOfControl:'controlled_by_other_extensions'},
    {...initial, levelOfControl:'not_controllable'}, {...initial, value:{mode:'fixed_servers'}},
    {...initial, value:{mode:'auto_detect'}}, {...initial, value:{mode:'system'}},
    {...initial, value:{mode:'pac_script'}}]) {
    current = other;
    await assert.rejects(Routing.apply(node), /未覆盖/);
    assert.equal(current, other);
  }
});

function compile(data) {
  const shExpMatch = (host, pattern) => pattern.startsWith('*') ? host.endsWith(pattern.slice(1)) : host === pattern;
  const fn = vm.runInNewContext(data + '\nFindProxyForURL', { shExpMatch });
  return url => fn(url, new URL(url).hostname);
}

test('论坛子域优先使用所选节点，外站保留固定代理、旁路规则与 WebSocket', () => {
  const { Subscription, Routing } = env();
  const node = Subscription.parse(sample)[0];
  const original = { mode: 'fixed_servers', rules: {
    proxyForHttp: { host: 'old.example', port: 3128 },
    proxyForHttps: { scheme: 'https', host: 'secure.example' },
    fallbackProxy: { scheme: 'socks5', host: 'fallback.example' },
    bypassList: ['*.lan', 'intranet.example', '<local>']
  } };
  const route = compile(Routing.pac(node, original));
  assert.equal(route('https://linux.do/'), 'SOCKS5 node.example:1080');
  assert.equal(route('https://connect.linux.do/'), 'SOCKS5 node.example:1080');
  assert.equal(route('wss://chat.linux.do/'), 'SOCKS5 node.example:1080');
  assert.equal(route('https://cdn3.ldstatic.com/'), 'SOCKS5 node.example:1080');
  assert.equal(route('https://idcflare.com/'), 'HTTPS secure.example:443');
  assert.equal(route('https://linux.do.example/'), 'HTTPS secure.example:443');
  assert.equal(route('http://example.org/'), 'PROXY old.example:3128');
  assert.equal(route('wss://example.org/'), 'SOCKS5 fallback.example:1080');
  for (const url of ['http://test.lan', 'https://intranet.example', 'http://test']) {
    assert.equal(route(url), 'DIRECT');
  }
  for (const pattern of ['10.0.0.0/8', '<-loopback>', 'https://example.org', 'foo:443']) {
    original.rules.bypassList = [pattern];
    assert.throws(() => Routing.pac(node, original), /未覆盖/);
  }
});

test('连续切换并重开设置页后仍保留初始固定代理', async () => {
  const { Subscription, Routing, context } = env();
  let current = { levelOfControl: 'controllable_by_this_extension',
    value: {mode:'fixed_servers',rules:{singleProxy:{host:'old.example',port:8080}}} };
  context.chrome.proxy = {settings:{
    get: (_, cb) => cb(current),
    set: ({value}, cb) => { current = { levelOfControl: 'controlled_by_this_extension', value }; cb(); }
  }};
  const node = Subscription.parse(sample)[0];
  await Routing.apply(node);
  const reopened = env();
  reopened.context.chrome.proxy = context.chrome.proxy;
  await reopened.Routing.apply({ ...node, port: 1081 });
  const route = compile(current.value.pacScript.data);
  assert.equal(route('https://linux.do'), 'SOCKS5 node.example:1081');
  assert.equal(route('https://example.com'), 'PROXY old.example:8080');
});

test('系统代理默认不可覆盖，临时直连确认和旧版升级只清理本扩展的规则', async () => {
  const { Subscription, Routing, context } = env();
  const initial = {levelOfControl:'controllable_by_this_extension',value:{mode:'system'}};
  let current = initial, startup, installed;
  context.chrome.runtime.onStartup = { addListener: fn => { startup = fn; } };
  context.chrome.runtime.onInstalled = { addListener: fn => { installed = fn; } };
  context.chrome.proxy = { settings: {
    get: (_, cb) => cb(current),
    set: ({value}, cb) => { current = { levelOfControl: 'controlled_by_this_extension', value }; cb(); },
    clear: ({scope}) => { assert.equal(scope, 'regular_only'); current = initial; }
  }};
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../background/proxy-migration.js'), 'utf8'), context);
  const node = Subscription.parse(sample)[0];
  await assert.rejects(Routing.apply(node), /系统/);
  assert.equal(current, initial);
  await Routing.apply(node, true);
  assert.equal((await Routing.status()).active, 'SOCKS5 node.example:1080');
  startup();
  assert.equal(current, initial);
  const old = {mode: 'pac_script',pacScript:{data:'host.slice(-9) === ".linux.do" ... return "DIRECT";'}};
  current = {value:old,levelOfControl:'controlled_by_other_extensions'};
  installed();
  assert.equal(current.value, old);
  current.levelOfControl = 'controlled_by_this_extension';
  installed();
  assert.equal(current, initial);
  current = {levelOfControl:'controlled_by_this_extension',value:{mode:'pac_script',pacScript:{data:'// linuxdo-site-v1 {}'}}};
  installed();
  assert.equal(current, initial);
});

test('Firefox 仅处理论坛和静态资源的 HTTPS 请求，未选中、无痕和其他站点保留原结果', async () => {
  const { context, Subscription } = env();
  let listener, urls, stored = {};
  context.browser = {
    proxy: { onRequest: { addListener: (fn, filter) => { listener = fn; urls = filter.urls; } } },
    permissions: { contains: async () => true },
    storage: { local: {
      get: async () => stored, set: async value => { stored = value; }, remove: async key => { delete stored[key]; }
    } }
  };
  for (const file of ['options/gecko.js', 'background/gecko-proxy.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const api = vm.runInContext('SiteProxy', context);
  assert.deepEqual([...urls], ['https://*.linux.do/*', 'https://*.ldstatic.com/*']);
  const request = { url: 'https://linux.do/latest' };
  assert.equal(await listener(request), undefined);
  await api.apply(Subscription.parse(sample)[0]);
  assert.equal((await api.status()).active, 'SOCKS5 node.example:1080');
  assert.deepEqual(structuredClone(await listener(request)), [
    {type:'socks',host:'node.example',port:1080,proxyDNS:true},null
  ]);
  assert.equal(await listener({...request, incognito:true}), undefined);
  for (const host of ['connect.linux.do', 'cdn3.ldstatic.com', 'A.B.LINUX.DO.']) {
    assert.deepEqual(await listener({url:'https://' + host + '/'}), await listener(request));
  }
  for (const url of ['https://evillinux.do/', 'https://linux.do.example/', 'https://badldstatic.com/', 'http://linux.do/']) {
    assert.equal(await listener({url}), undefined);
  }
  assert.equal(await listener({url:'https://example.org/'}), undefined);
  await api.clear();
  assert.equal(await listener(request), undefined);
});
