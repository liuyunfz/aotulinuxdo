// Node 测试：在伪造的浏览器环境里加载 page-hook.js + read-guard.js，验证限流识别逻辑。
// 运行：node test-read-guard.js <扩展目录>
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = process.argv[2] || path.join(__dirname, '..');
const ORIGIN = 'https://linux.do';

function makeEnv({ verifyLastRead = () => 999, screenTrack = null } = {}) {
  const listeners = [];
  const storageListeners = new Set();
  const store = new Map();
  const win = {};
  let inner = win; // vm 内部的 window 与外部对象不是同一引用
  Object.assign(win, {
    location: { origin: ORIGIN, href: `${ORIGIN}/t/topic/1`, hostname: 'linux.do' },
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.push(fn);
      if (type === 'storage') storageListeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === 'storage') storageListeners.delete(fn);
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    postMessage: (data) => setTimeout(() => listeners.slice().forEach(fn => fn({ source: inner, data: structuredClone(data) })), 0),
    localStorage: { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    document: { hasFocus: () => true },
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Math, Date, Number, String, Array, Object, Map, Set, console, AbortController,
    Discourse: screenTrack ? { __container__: { lookup: () => screenTrack } } : undefined
  });
  win.window = win;

  // 伪 XHR：由测试设置下一次响应
  class FakeXHR {
    open(method, url) { this._m = method; this._u = url; }
    addEventListener(type, fn) { (this._l ||= {})[type] = fn; }
    getResponseHeader(name) { return (this._resHeaders || {})[name.toLowerCase()] ?? null; }
    send(body) {
      const res = FakeXHR.next.shift() || { status: 200, headers: {}, body: '' };
      setTimeout(() => {
        this.status = res.status; this._resHeaders = res.headers || {}; this.responseType = ''; this.responseText = res.body || '';
        this._l?.loadend?.();
      }, 0);
    }
  }
  FakeXHR.next = [];
  win.XMLHttpRequest = FakeXHR;
  win.fetch = async (url) => {
    if (String(url).includes('/topics/timings')) {
      return { status: 429, ok: false, url: ORIGIN + '/topics/timings', headers: { get: n => (n.toLowerCase() === 'retry-after' ? '15' : null) }, clone: () => ({ text: async () => '' }) };
    }
    const topicId = Number(String(url).match(/\/t\/(\d+)\.json/)?.[1]);
    return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ last_read_post_number: verifyLastRead(topicId) }) };
  };

  const ctx = vm.createContext(win);
  inner = vm.runInContext('globalThis', ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'content/page-hook.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'content/read-guard.js'), 'utf8'), ctx);

  const sendTimings = (topicId, posts, response) => {
    FakeXHR.next.push(response);
    const xhr = new win.XMLHttpRequest();
    xhr.open('POST', '/topics/timings');
    const body = posts.map(p => `timings%5B${p}%5D=1000`).join('&') + `&topic_time=3000&topic_id=${topicId}`;
    xhr.send(body);
  };
  const sendOther = (url, response) => {
    FakeXHR.next.push(response);
    const xhr = new win.XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.send('');
  };
  return { win, sendTimings, sendOther, store, storageListeners };
}

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

async function networkFixture(errorCode = null) {
  const env = makeEnv();
  const requests = [];
  let address = '192.0.2.10';
  let recoveries = 0;
  const guard = new env.win.AotuReadGuard({
    fetch: async (url, options) => {
      requests.push([url, options.credentials]);
      return { ok: true, text: async () => 'ip=' + address };
    },
    onRecovery: () => recoveries++
  });
  guard.handleRequest({ kind:'timings', path:'/topics/timings', status:429, retryAfter:'86400', errorCode });
  await guard.checkLocalNetwork();
  const move = async (ip = '192.0.2.12') => {
    address = ip;
    if (guard.exitCheck) guard.exitCheck.next = 0;
    await guard.checkLocalNetwork();
    await tick(5);
  };
  return { ...env, requests, guard, move, recoveries:()=>recoveries };
}

const tests = {
  async '出口变化后等待新的有效上报，成功后同步解除旧倒计时，不主动发送阅读请求'() {
    for (const code of [null, 'ip_daily']) {
      const {win, guard, move, recoveries, sendTimings, storageListeners, requests, store} = await networkFixture(code);
      let synced = 0;
      const peer = new win.AotuReadGuard({onRecovery:()=>synced++});
      const until = guard.getStatus().blockedUntil;
      await move();
      assert.strictEqual(guard.getStatus().exitChanged, true);
      assert.strictEqual(guard.getStatus().blockedUntil, until);
      assert.deepStrictEqual(requests, Array(2).fill([ORIGIN+'/cdn-cgi/trace','omit']));
      sendTimings(75, [4], {status:204});
      await tick();
      assert.strictEqual(guard.isBlocked(), false);
      assert.strictEqual(recoveries(), 1);
      storageListeners.forEach(fn=>fn({key:'autolinuxdo_read_guard_v1'}));
      assert.strictEqual(peer.isBlocked(), false);
      assert.strictEqual(synced, 1);
      assert.strictEqual(requests.length, 2);
      assert.doesNotMatch([...store.values()].join(''), /192\.0\.2/);
      peer.destroy();
      sendTimings(75, [5], {status:429,headers:{'retry-after':'600'}});
      await tick();
      assert.strictEqual(guard.isBlocked(), true);
      assert.strictEqual(guard.getStatus().exitChanged, false);
      assert.strictEqual(guard.getStatus().streak, 2);
    }
  },

  async '换回原地址、迟到的响应、HTML、空上报和其他请求保留原限流'() {
    const {guard, move, sendTimings, recoveries} = await networkFixture();
    const until = guard.getStatus().blockedUntil;
    await move();
    const event = {kind:'timings', method:'POST', status:200, path:'/topics/timings', validReport:true,
      startedAt: Date.now(), at:Date.now(), topicId:77, postNumbers:[1], totalMs:1000};
    for (const patch of [{startedAt:guard.exitCheck.changedAt-1},{path:'/other'},{method:'GET'},
      {validReport:false},{cfMitigated:'challenge'},{postNumbers:[]},{totalMs:0}]) {
      guard.handleRequest({...event, ...patch});
    }
    sendTimings(77,[1],{status:200,headers:{'content-type':'text/html'}});
    await tick();
    await move('192.0.2.10');
    assert.strictEqual(guard.getStatus().exitChanged, false);
    sendTimings(77,[2],{status:200});
    await tick();
    assert.strictEqual(guard.getStatus().blockedUntil, until);
    assert.strictEqual(recoveries(), 0);
  },

  async '账号、全局、混合限制、人工验证或手动暂停时不进行换网恢复'() {
    for (const code of ['id_10_secs', 'user_daily', 'global_limit']) {
      const {guard,requests} = await networkFixture(code);
      assert.strictEqual(requests.length, 0);
      assert.strictEqual(guard.getStatus().observingRecovery, false);
    }
    for (const other of ['challenge', 'global_rate_limit', 'rate_limit']) {
      const {guard,move,requests} = await networkFixture();
      guard.block(other,{manualOnly: other==='challenge',detail:other==='rate_limit'
        ? {source:'screen-track'} : {path:'/latest.json',status:429,errorCode:'ip_limit'}});
      await move();
      assert.strictEqual(guard.getStatus().observingRecovery, false);
      assert.strictEqual(requests.length, 1);
    }
    const {guard} = await networkFixture();
    guard.state.manualOnly = true;
    assert.strictEqual(guard.getStatus().observingRecovery, false);
  },

  async '另一页在成功响应前记录了更新的 429，当前页不能清空它'() {
    const {guard,win,move,recoveries} = await networkFixture();
    await move();
    const peer = new win.AotuReadGuard();
    peer.handleRequest({kind:'timings',path:'/topics/timings',status:429,retryAfter:'20'});
    guard.handleRequest({kind:'timings',path:'/topics/timings',method:'POST',status:200,
      startedAt:Date.now(),at:Date.now(),validReport:true,topicId:41,totalMs:1,postNumbers:[1]});
    assert.strictEqual(recoveries(), 0);
    assert.strictEqual(guard.isBlocked(), true);
    assert.strictEqual(new win.AotuReadGuard().isBlocked(),true);
  },

  async '手动确认 429 后允许单次重试，其他页取消预约，再次限流重新暂停'() {
    const { win, sendTimings, storageListeners } = makeEnv();
    const blocks = [];
    const a = new win.AotuReadGuard({onBlock:s=>blocks.push(s)});
    sendTimings(21, [1], {status:429, headers:{'retry-after':'86400'}});
    await tick();
    const before = a.getStatus();
    assert.strictEqual(before.canRetry429, true);
    assert.strictEqual(a.resetForManualStart().blocked, true);
    let cancellations = 0;
    const b = new win.AotuReadGuard({onRetryElsewhere:()=>cancellations++});
    assert.strictEqual(a.resetForManualStart({retry429:before}).blocked, false);
    storageListeners.forEach(fn => fn({key:'autolinuxdo_read_guard_v1'}));
    assert.strictEqual(cancellations, 1);
    assert.strictEqual(b.isBlocked(), false);
    b.destroy();
    sendTimings(21, [1], {status:429, headers:{'retry-after':'600'}});
    await tick();
    assert.strictEqual(blocks.length, 2);
    assert.ok(a.getStatus().remainingMs >= 600000 && a.getStatus().remainingMs < 700000);
    assert.strictEqual(a.getStatus().streak, 2);
    assert.strictEqual(a.resetForManualStart({retry429:before}).blocked, true);
  },

  async '确认期间的重复 429 和网页验证不受旧确认影响'() {
    const { win } = makeEnv();
    const g = new win.AotuReadGuard();
    const r = {kind:'timings',status:429,retryAfter:'86400',path:'/topics/timings'};
    g.handleRequest(r);
    const before = g.getStatus();
    await tick();
    const other = new win.AotuReadGuard();
    other.handleRequest({...r, retryAfter:'30'});
    assert.strictEqual(other.getStatus().blockedUntil, before.blockedUntil);
    assert.strictEqual(g.resetForManualStart({retry429:before}).blocked, true);
    g.block('challenge', {manualOnly:true});
    g.handleRequest({...r, retryAfter:'90000'});
    assert.strictEqual(g.getStatus().canRetry429, false);
    assert.strictEqual(g.resetForManualStart({retry429:g.getStatus()}).blocked, true);
  },

  async '只有之后同一接口的有效 POST 能提供上报成功提示，不自动重启'() {
    const { win, sendTimings, sendOther } = makeEnv();
    const g = new win.AotuReadGuard();
    sendTimings(31,[1],{status:429,headers:{'retry-after':'86400'}});
    await tick();
    const before = g.getStatus();
    sendOther('/latest.json',{status:200});
    sendTimings(31,[1],{status:200,headers:{'content-type':'text/html'}});
    g.handleRequest({kind:'timings',method:'POST',path:'/topics/timings',status:200,startedAt:before.blockTime-1,validReport:true});
    await tick();
    assert.strictEqual(g.getStatus().lastReport, null);
    sendTimings(31,[2],{status:204});
    await tick();
    assert.strictEqual(g.getStatus().lastReport.status, 204);
    assert.strictEqual(g.getStatus().blockedUntil, before.blockedUntil);
    sendTimings(31,[3],{status:429,headers:{'retry-after':'600'}});
    await tick();
    assert.strictEqual(g.getStatus().lastReport, null);
  },

  async '旧的 24 小时记录保留绝对时间，缺少错误码时范围未知'() {
    const { win } = makeEnv();
    const deadline = Date.now() + 544 * 60000;
    win.localStorage.setItem('autolinuxdo_read_guard_v1', JSON.stringify({
      reason: 'rate_limit', scope: 'ip', blockedUntil: deadline,
      detail: { path: '/topics/timings', status: 429, retryAfter: '85355' },
      history: [{ at: deadline - 86403000, cooldown: 86403000, reason: 'rate_limit',
        detail: {path:'/topics/timings', status:429, retryAfter:'86400'} }]
    }));
    let requests = 0;
    const g = new win.AotuReadGuard({fetch: () => { requests++; }});
    const s = g.getStatus();
    assert.match(s.explanation, /topics\/timings · 限流范围未知/);
    assert.match(s.explanation, /Retry-After 86400 秒/);
    assert.strictEqual(s.canSkipLocal, false);
    assert.strictEqual(await g.checkLocalNetwork(), false);
    assert.strictEqual(requests, 1);
    assert.strictEqual(g.getStatus().exitChanged, false);
    assert.strictEqual(g.resetForManualStart({skipLocal:true}).blockedUntil, deadline);
    g.block('server_error');
    assert.strictEqual(g.getStatus().reason, 'rate_limit');
  },

  async '不同限流原因以最长等待为准，已读校验同时读取响应头和响应体'() {
    const { win } = makeEnv();
    const g = new win.AotuReadGuard({fetch: async () => ({
      status: 429,
      headers: {get: key => key === 'Retry-After' ? '45' : 'user_daily'},
      json: async () => ({extras: {wait_seconds: 7200}})
    })});
    g.handleRequest({kind:'timings', topicId:7, postNumbers:[1], status:200});
    await g.beforeLeaveTopic(7);
    const s = g.getStatus();
    assert.match(s.explanation, /已读进度校验 · 按账号限流 · user_daily/);
    assert.match(s.explanation, /wait_seconds 7200 秒/);
    assert.ok(s.remainingMs >= 7200000);
    g.handleRequest({kind:'timings', status:429, errorCode:'ip_10_secs_limit', retryAfter:'12'});
    assert.strictEqual(g.getStatus().explanation, s.explanation);
    assert.strictEqual(g.getStatus().blockedUntil, s.blockedUntil);
  },

  async '手动跳过本地暂停，同源标签页同步解除，站点队列等待不可跳过'() {
    const { win, storageListeners } = makeEnv();
    const a = new win.AotuReadGuard();
    a.block('no_effect');
    const b = new win.AotuReadGuard();
    assert.strictEqual(a.resetForManualStart().canSkipLocal, true);
    assert.strictEqual(a.resetForManualStart({skipLocal:true}).blocked, false);
    storageListeners.forEach(fn => fn({key:'autolinuxdo_read_guard_v1'}));
    assert.strictEqual(b.isBlocked(), false);
    b.block('rate_limit', {waitMs: 45000, detail:{source:'screen-track'}});
    assert.strictEqual(b.resetForManualStart({skipLocal:true}).blocked, true);
    assert.doesNotMatch(b.getStatus().reasonText, /429/);
  },

  async '本地暂停只在前台检测 IP，检测失败、重复地址及 IPv6 等价写法均不解除'() {
    const { win, store } = makeEnv();
    const responses = ['ip=2001:db8::1', 'invalid', 'ip=2001:db8:0::1', 'ip=2001:db8::2'];
    const requests = [];
    const g = new win.AotuReadGuard({ fetch: async (url, options) => {
      requests.push([url, options.credentials]);
      return {ok:true, text:async () => responses.shift()};
    }});
    g.block('server_error');
    win.document.hasFocus = () => false;
    assert.strictEqual(await g.checkLocalNetwork(), false);
    assert.strictEqual(requests.length, 0);
    win.document.hasFocus = () => true;
    assert.strictEqual(await g.checkLocalNetwork(), false);
    assert.strictEqual(await g.checkLocalNetwork(), false);
    assert.deepStrictEqual(requests, [[ORIGIN + '/cdn-cgi/trace', 'omit']]);
    for (const changed of [false, false, true]) {
      g.exitCheck.next = 0;
      assert.strictEqual(await g.checkLocalNetwork(), changed);
    }
    assert.strictEqual(g.isBlocked(), false);
    assert.doesNotMatch([...store.values()].join(''), /2001:db8/);
  },

  async '换网结果晚到时，不清除新出现的 429'() {
    const { win } = makeEnv();
    let finish;
    const g = new win.AotuReadGuard({fetch: async () => ({ok:true, text:async () => 'ip=192.0.2.1'})});
    g.block('server_error');
    await g.checkLocalNetwork();
    g.exitCheck.next = 0;
    g.fetchImpl = () => new Promise(resolve => { finish = resolve; });
    const pending = g.checkLocalNetwork();
    g.handleRequest({kind:'timings', status:429, errorCode:'ip_1_day', retryAfter:'86400'});
    finish({ok:true, text:async () => 'ip=192.0.2.2'});
    assert.strictEqual(await pending, false);
    assert.match(g.getStatus().explanation, /按 IP 限流/);
    assert.ok(g.getStatus().remainingMs >= 86400000);
  },

  async '阅读面板重建后显示冷却，可预约、取消，到期重新检查每日上限'() {
    const { win } = makeEnv();
    const src = fs.readFileSync(path.join(root, 'content/assistant.js'), 'utf8');
    const proto = vm.runInContext(src.slice(0, src.lastIndexOf('// 初始化\n')) + '\nBrowseController.prototype', win);
    const memory = new Map();
    const label = {};
    const c = Object.assign(Object.create(proto), {
      readGuard: new win.AotuReadGuard(), readGuardCountdownTimer:null,
      button:{querySelector:()=>label, classList:{remove(){},toggle(){}}},
      showNotification(){}, stopScrolling(){}, stopNavigationGuard(){},
      setSessionStorage:(k,v)=>memory.set(k,v), t:k=>k,
      stopAfterReadEnabled:true, todayReadCount:5, stopAfterReadCount:5,
      updateReadStatsDisplay(){this.checkedLimit=true;}
    });
    try {
      c.readGuard.handleRequest({kind:'timings', status:429, path:'/topics/timings', retryAfter:'86400'});
      const deadline = c.readGuard.getStatus().blockedUntil;
      for (let i=0; i<2; i++) {
        c.guardInfo = {hidden:true, children:[{},{},{},{}]};
        c.renderReadGuard();
        assert.strictEqual(c.guardInfo.hidden, false);
        assert.strictEqual(c.guardInfo.children[3].hidden, false);
        assert.match(c.guardInfo.children[3].textContent, /跳过 429 冷却并重试/);
        assert.match(c.guardInfo.children[2].textContent, /预计重试 .*\n剩余 24:/);
        assert.strictEqual(label.textContent, '到期自动开始阅读');
      }
      await c.handleButtonClick();
      assert.strictEqual(label.textContent, '取消自动恢复');
      assert.strictEqual(memory.get('readGuardScheduled'), true);
      await c.handleButtonClick();
      assert.strictEqual(memory.get('readGuardPaused'), false);
      assert.strictEqual(c.readGuard.getStatus().blockedUntil, deadline);
      await c.handleButtonClick();
      win.confirm = () => false;
      await c.retryReading({isTrusted:true});
      assert.strictEqual(c.readGuard.getStatus().blockedUntil, deadline);
      assert.strictEqual(c.readGuardScheduled, true);
      win.confirm = () => true;
      await c.retryReading({isTrusted:false});
      assert.strictEqual(c.readGuard.getStatus().blockedUntil, deadline);
      await c.retryReading({isTrusted:true});
      assert.strictEqual(c.readGuard.isBlocked(), false);
      assert.strictEqual(c.readGuardScheduled, false);
      assert.strictEqual(c.checkedLimit, true);
      c.checkedLimit = false;
      c.readGuard.handleRequest({kind:'timings', status:429, path:'/topics/timings', retryAfter:'60'});
      await c.handleButtonClick();
      c.readGuard.state.blockedUntil = Date.now() - 1;
      c.renderReadGuard();
      assert.strictEqual(c.checkedLimit, true);
      assert.strictEqual(c.guardInfo.hidden, true);
      assert.strictEqual(memory.get('readGuardScheduled'), false);
    } finally { c.clearReadGuardTimers(); }
  },

  async 'timings 200 + 服务端已计入 → effective'() {
    const { win, sendTimings } = makeEnv({ verifyLastRead: () => 5 });
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendTimings(1, [1, 2, 3, 4, 5], { status: 200 });
    await tick();
    const v = await g.beforeLeaveTopic(1);
    assert.strictEqual(v.proceed, true);
    assert.strictEqual(v.effective, true);
    assert.strictEqual(blocks.length, 0);
    assert.strictEqual(g.hookSeen, true);
  },

  async 'timings 429 + Retry-After → 暂停并按 Retry-After 冷却'() {
    const { win, sendTimings } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendTimings(2, [1], { status: 429, headers: { 'retry-after': '30', 'discourse-rate-limit-error-code': 'topics_timings' }, body: '{"error_type":"rate_limit","extras":{"wait_seconds":30}}' });
    await tick();
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(blocks[0].reason, 'rate_limit');
    assert.ok(blocks[0].remainingMs >= 33000 && blocks[0].remainingMs <= 37000, `remaining=${blocks[0].remainingMs}`);
    assert.strictEqual(blocks[0].autoResume, true);
    const v = await g.beforeLeaveTopic(2);
    assert.strictEqual(v.proceed, false);
    // 冷却中的重复 429 不重复通知
    sendTimings(2, [1], { status: 429, headers: { 'retry-after': '30' } });
    await tick();
    assert.strictEqual(blocks.length, 1);
    // 冷却中手动开始不能清除
    assert.strictEqual(g.resetForManualStart().blocked, true);
  },

  async 'fetch 发出的 timings 429 同样能识别'() {
    const { win } = makeEnv();
    const blocks = [];
    new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    await win.fetch('/topics/timings', { method: 'POST', body: 'timings%5B1%5D=500&topic_id=7&topic_time=500' });
    await tick();
    assert.strictEqual(blocks[0]?.reason, 'rate_limit');
    assert.strictEqual(blocks[0].detail.topicId, 7);
    assert.ok(blocks[0].remainingMs >= 18000);
  },

  async '429 无 Retry-After → 保底 10 分钟'() {
    const { win, sendTimings } = makeEnv();
    const blocks = [];
    new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendTimings(3, [1], { status: 429, headers: {}, body: 'Too Many Requests' });
    await tick();
    assert.ok(blocks[0].remainingMs >= 10 * 60000, `remaining=${blocks[0].remainingMs}`);
  },

  async '冷却结束后又被限流 → 指数退避'() {
    const { win, sendTimings } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendTimings(4, [1], { status: 429, headers: { 'retry-after': '5' } });
    await tick();
    // 模拟冷却已结束
    g.state.blockedUntil = Date.now() - 1; g.state.lastBlockEndsAt = Date.now() - 1000;
    sendTimings(4, [1], { status: 429, headers: { 'retry-after': '5' } });
    await tick();
    assert.strictEqual(blocks.length, 2);
    assert.strictEqual(blocks[1].streak, 2);
    assert.ok(blocks[1].remainingMs >= 2 * 60000, `remaining=${blocks[1].remainingMs}`);
    g.state.blockedUntil = Date.now() - 1; g.state.lastBlockEndsAt = Date.now() - 1000;
    sendTimings(4, [1], { status: 429, headers: { 'retry-after': '5' } });
    await tick();
    assert.ok(blocks[2].remainingMs >= 4 * 60000, `remaining=${blocks[2].remainingMs}`);
  },

  async '连续 5 次限流 → 放弃自动恢复'() {
    const { win, sendTimings } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    for (let i = 0; i < 5; i++) {
      g.state.blockedUntil = Date.now() - 1; g.state.lastBlockEndsAt = Date.now() - 1000;
      sendTimings(5, [1], { status: 429, headers: { 'retry-after': '5' } });
      await tick();
    }
    const last = blocks.at(-1);
    assert.strictEqual(last.manualOnly, true);
    assert.strictEqual(last.gaveUp, true);
    assert.strictEqual(g.resetForManualStart().blocked, true);
  },

  async '200 但服务端未推进 last_read → 第 2 帖判定静默限流'() {
    const { win, sendTimings } = makeEnv({ verifyLastRead: () => 1 });
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendTimings(10, [1, 2, 3], { status: 200 });
    await tick();
    let v = await g.beforeLeaveTopic(10);
    assert.deepStrictEqual([v.proceed, v.effective, v.reason], [true, false, 'not_counted']);
    sendTimings(11, [1, 2, 3], { status: 200 });
    await tick();
    v = await g.beforeLeaveTopic(11);
    assert.strictEqual(v.proceed, false);
    assert.strictEqual(blocks[0].reason, 'silent_throttle');
  },

  async '连续 3 帖没有成功上报 → no_effect'() {
    const { win } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    const r1 = await g.beforeLeaveTopic(20);
    const r2 = await g.beforeLeaveTopic(21);
    const r3 = await g.beforeLeaveTopic(22);
    assert.deepStrictEqual([r1.proceed, r1.effective, r2.proceed, r3.proceed], [true, false, true, false]);
    assert.strictEqual(blocks[0].reason, 'no_effect');
  },

  async 'Cloudflare 挑战 → 需人工处理，手动开始后清除'() {
    const { win, sendOther } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendOther('/latest.json', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    await tick();
    assert.strictEqual(blocks[0].reason, 'challenge');
    assert.strictEqual(blocks[0].manualOnly, true);
    assert.strictEqual(g.isBlocked(), true);
    assert.strictEqual(g.resetForManualStart().blocked, false);
  },

  async '全局 429 停止阅读，点赞类 429 不影响阅读'() {
    const { win, sendOther } = makeEnv();
    const blocks = [];
    new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    sendOther('/discourse-reactions/posts/1/custom-reactions/heart/toggle.json', { status: 429, headers: { 'retry-after': '60' }, body: '{"error_type":"rate_limit"}' });
    await tick();
    assert.strictEqual(blocks.length, 0);
    sendOther('/latest.json', { status: 429, headers: { 'retry-after': '8', 'discourse-rate-limit-error-code': 'ip_10_secs_limit' } });
    await tick();
    assert.strictEqual(blocks[0].reason, 'global_rate_limit');
  },

  async '状态持久化：新页面实例仍处于冷却'() {
    const env = makeEnv();
    const g1 = new env.win.AotuReadGuard({});
    env.sendTimings(30, [1], { status: 429, headers: { 'retry-after': '120' } });
    await tick();
    const g2 = new env.win.AotuReadGuard({});
    assert.strictEqual(g2.isBlocked(), true);
    assert.ok(g2.getStatus().remainingMs > 100000);
    g1.destroy(); g2.destroy();
  },

  async '已打开的标签页收到其它页的暂停，旧计时器不能缩短等待'() {
    const { win, storageListeners } = makeEnv();
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: status => blocks.push(status) });
    const key = 'autolinuxdo_read_guard_v1';
    const deadline = Date.now() + 60000;
    for (const blockedUntil of [deadline, deadline - 30000]) {
      win.localStorage.setItem(key, JSON.stringify({ reason: 'rate_limit', blockedUntil }));
      storageListeners.forEach(fn => fn({ key }));
    }
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(g.getStatus().blockedUntil, deadline);
    g.destroy();
    assert.strictEqual(storageListeners.size, 0);
  },

  async '长冷却按较长的服务端提示等待，手动开始和验证提示均不能缩短'() {
    const { win, sendTimings } = makeEnv();
    const g = new win.AotuReadGuard();
    sendTimings(50, [1], { status: 429, headers: { 'retry-after': '60' }, body: '{"extras":{"wait_seconds":7200}}' });
    await tick();
    assert.ok(g.getStatus().remainingMs >= 7200000);
    g.block('challenge', { manualOnly: true });
    assert.ok(g.resetForManualStart().remainingMs >= 7200000);
  },

  async 'HTTP 日期格式的 Retry-After 也能正确处理'() {
    const { win, sendTimings } = makeEnv();
    const g = new win.AotuReadGuard();
    sendTimings(51, [1], { status: 429, headers: { 'retry-after': new Date(Date.now() + 900000).toUTCString() } });
    await tick();
    assert.ok(g.getStatus().remainingMs >= 900000);
  },

  async '已在冷却中时离开帖子不再触发队列发送'() {
    const { win } = makeEnv();
    const g = new win.AotuReadGuard();
    g.block('rate_limit');
    g.drain = () => assert.fail('冷却中不应发送队列');
    assert.strictEqual((await g.beforeLeaveTopic(52)).proceed, false);
  },

  async 'drain：冲刷 ScreenTrack 队列直到发送完成'() {
    const st = {
      _consolidatedTimings: [{ topicId: 40, timings: { 1: 1000 }, topicTime: 1000 }],
      _inProgress: false, _blockSendingToServerTill: 0, _topicId: 40,
      scrolled() {}, tick() {}, flush() {},
      sendNextConsolidatedTiming() { this._inProgress = true; setTimeout(() => { this._consolidatedTimings.pop(); this._inProgress = false; }, 50); }
    };
    const { win } = makeEnv({ screenTrack: st });
    const g = new win.AotuReadGuard({});
    const r = await g.drain(3000);
    assert.strictEqual(r.available, true);
    assert.strictEqual(r.drained, true);
    assert.strictEqual(r.pending, 0);
  },

  async 'drain：ScreenTrack 自身处于退避 → beforeLeaveTopic 暂停'() {
    const st = {
      _consolidatedTimings: [{ topicId: 41, timings: { 1: 1000 }, topicTime: 1000 }],
      _inProgress: false, _blockSendingToServerTill: Date.now() + 40000, _topicId: 41,
      scrolled() {}, tick() {}, flush() {}, sendNextConsolidatedTiming() {}
    };
    const { win } = makeEnv({ screenTrack: st });
    const blocks = [];
    const g = new win.AotuReadGuard({ onBlock: s => blocks.push(s) });
    const v = await g.beforeLeaveTopic(41);
    assert.strictEqual(v.proceed, false);
    assert.strictEqual(blocks[0].reason, 'rate_limit');
    assert.ok(blocks[0].remainingMs >= 40000);
  }
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed++;
      console.log(`✗ ${name}\n   ${error.stack.split('\n').slice(0, 3).join('\n   ')}`);
    }
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
