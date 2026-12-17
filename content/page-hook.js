// 运行在页面主世界（MAIN world），document_start 注入。
//
// 为什么需要它：Chrome 扩展的普通 content script 运行在隔离世界，
// 在那里改写 window.fetch / XMLHttpRequest 只能拦截扩展自己的请求，
// 看不到 Discourse 前端（ScreenTrack 服务）发出的 POST /topics/timings。
// 而 Discourse 前端遇到 429 时会静默排队重试，页面 DOM 完全正常，
// 所以旧逻辑无法识别“阅读接口已被限流”。
//
// 本脚本只做观测和转发，不修改任何请求内容：
//   1. 观测 /topics/timings 的请求体与响应状态（含 Retry-After / wait_seconds）；
//   2. 观测其它同源请求中的 429 与 Cloudflare 挑战（cf-mitigated: challenge）；
//   3. 应隔离世界的请求，读取 / 冲刷 Discourse ScreenTrack 的待发送队列。
(() => {
  'use strict';
  if (window.__aotuReadHookInstalled) return;
  window.__aotuReadHookInstalled = true;

  const HOOK_SOURCE = 'aotulinuxdo-page-hook';
  const GUARD_SOURCE = 'aotulinuxdo-read-guard';
  const TIMINGS_PATH_RE = /\/topics\/timings\/?$/;

  const post = payload => {
    try {
      window.postMessage({ source: HOOK_SOURCE, ...payload }, window.location.origin);
    } catch (_) {
      // 观测失败不能影响页面
    }
  };

  const toUrl = value => {
    try {
      return new URL(String(value), window.location.href);
    } catch (_) {
      return null;
    }
  };

  const toParams = body => {
    if (body == null) return null;
    if (typeof body === 'string') {
      const text = body.trim();
      if (text.startsWith('{')) {
        try {
          const json = JSON.parse(text);
          const params = new URLSearchParams();
          if (json.topic_id != null) params.set('topic_id', json.topic_id);
          if (json.topic_time != null) params.set('topic_time', json.topic_time);
          Object.entries(json.timings || {}).forEach(([k, v]) => params.set(`timings[${k}]`, v));
          return params;
        } catch (_) {
          return null;
        }
      }
      return new URLSearchParams(text);
    }
    if (body instanceof URLSearchParams) return body;
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const params = new URLSearchParams();
      for (const [k, v] of body.entries()) if (typeof v === 'string') params.append(k, v);
      return params;
    }
    return null;
  };

  const parseTimingsBody = body => {
    const params = toParams(body);
    if (!params) return { topicId: null, topicTime: 0, postNumbers: [], totalMs: 0 };
    const postNumbers = [];
    let totalMs = 0;
    for (const [key, value] of params.entries()) {
      const match = key.match(/^timings\[(\d+)\]$/);
      if (!match) continue;
      postNumbers.push(Number(match[1]));
      totalMs += Number(value) || 0;
    }
    return {
      topicId: Number(params.get('topic_id')) || null,
      topicTime: Number(params.get('topic_time')) || 0,
      postNumbers,
      totalMs
    };
  };

  const report = ({ url, method, status, getHeader, readBody, requestBody, startedAt, finalUrl }) => {
    const target = toUrl(url);
    if (!target || target.origin !== window.location.origin) return;

    const isTimings = TIMINGS_PATH_RE.test(target.pathname);
    const cfMitigated = getHeader('cf-mitigated');
    const isChallenge = status === 403 && /challenge/i.test(cfMitigated || '');
    if (!isTimings && status !== 429 && !isChallenge) return;

    const base = {
      type: 'request',
      kind: isTimings ? 'timings' : 'other',
      path: target.pathname,
      method: String(method || 'GET').toUpperCase(),
      status,
      retryAfter: getHeader('Retry-After') || null,
      errorCode: getHeader('Discourse-Rate-Limit-Error-Code') || null,
      cfMitigated: cfMitigated || null,
      hasFocus: document.hasFocus(),
      startedAt,
      at: Date.now(),
      ...(isTimings ? parseTimingsBody(requestBody) : {})
    };

    if (status !== 429) {
      if (isTimings && status >= 200 && status < 300) {
        const final = toUrl(finalUrl || url);
        base.validReport = final?.origin === target.origin && final.pathname === target.pathname &&
          !/text\/html/i.test(getHeader('Content-Type') || '') && !!base.topicId && base.totalMs > 0;
      }
      post(base);
      return;
    }

    Promise.resolve()
      .then(readBody)
      .then(text => {
        let waitSeconds = null;
        let errorType = null;
        try {
          const json = JSON.parse(text || '');
          waitSeconds = Number(json?.extras?.wait_seconds) || null;
          errorType = json?.error_type || null;
        } catch (_) {
          // 全局限流返回的是纯文本，忽略
        }
        post({ ...base, waitSeconds, errorType });
      })
      .catch(() => post(base));
  };

  // ---------- XMLHttpRequest（Discourse 的 ajax() 基于 jQuery，走 XHR） ----------
  const xhrProto = XMLHttpRequest.prototype;
  const originalOpen = xhrProto.open;
  const originalSend = xhrProto.send;

  xhrProto.open = function(method, url) {
    try {
      this.__aotuMeta = { method, url };
    } catch (_) {}
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function(body) {
    const meta = this.__aotuMeta;
    if (meta) {
      meta.body = body;
      const startedAt = Date.now();
      try {
        this.addEventListener('loadend', () => {
          try {
            report({
              url: meta.url,
              finalUrl: this.responseURL,
              startedAt,
              method: meta.method,
              status: this.status,
              requestBody: meta.body,
              getHeader: name => {
                try {
                  return this.getResponseHeader(name);
                } catch (_) {
                  return null;
                }
              },
              readBody: () => {
                if (this.responseType === '' || this.responseType === 'text') return this.responseText;
                if (this.responseType === 'json') return JSON.stringify(this.response);
                return '';
              }
            });
          } catch (_) {}
        }, { once: true });
      } catch (_) {}
    }
    return originalSend.apply(this, arguments);
  };

  // ---------- fetch ----------
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function(input, init) {
      let url = '';
      let method = 'GET';
      let requestBody = null;
      try {
        if (typeof input === 'string' || input instanceof URL) {
          url = String(input);
        } else if (input && typeof input.url === 'string') {
          url = input.url;
          method = input.method || method;
        }
        if (init?.method) method = init.method;
        if (init && 'body' in init) requestBody = init.body;
      } catch (_) {}

      const startedAt = Date.now();
      const promise = originalFetch.apply(this, arguments);
      promise.then(response => {
        try {
          report({
            url: url || response.url,
            finalUrl: response.url,
            startedAt,
            method,
            status: response.status,
            requestBody,
            getHeader: name => response.headers.get(name),
            readBody: () => response.clone().text()
          });
        } catch (_) {}
      }, error => {
        try {
          const target = toUrl(url);
          if (target && target.origin === window.location.origin && TIMINGS_PATH_RE.test(target.pathname)) {
            post({ type: 'request', kind: 'timings', path: target.pathname, method, status: 0, error: String(error), at: Date.now(), ...parseTimingsBody(requestBody) });
          }
        } catch (_) {}
      });
      return promise;
    };
  }

  // ---------- ScreenTrack 队列桥 ----------
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const getScreenTrack = () => {
    try {
      return window.Discourse?.__container__?.lookup?.('service:screen-track') || null;
    } catch (_) {
      return null;
    }
  };

  const snapshot = st => {
    if (!st) return { available: false };
    const queue = Array.isArray(st._consolidatedTimings) ? st._consolidatedTimings : null;
    return {
      available: true,
      pending: queue ? queue.length : null,
      pendingTopics: queue ? queue.map(item => Number(item.topicId) || null) : [],
      inProgress: !!st._inProgress,
      blockedUntil: Number(st._blockSendingToServerTill) || 0,
      ajaxFailures: Number(st._ajaxFailures) || 0,
      currentTopicId: st._topicId != null ? Number(st._topicId) : null,
      hasFocus: document.hasFocus()
    };
  };

  // 立即把当前帖已累计的阅读时间冲刷进队列，并等待队列发送完。
  // 用于整页跳转前：Discourse 不会在页面卸载时补发，队列里的阅读记录会直接丢失。
  const drain = async timeoutMs => {
    const st = getScreenTrack();
    if (!st) return { ...snapshot(null), drained: null };
    if (st._blockSendingToServerTill > Date.now()) return { ...snapshot(st), drained: false, blocked: true };
    try {
      st.scrolled?.();
      st.tick?.();
      if (!st._inProgress) st.flush?.();
    } catch (_) {}

    const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 8000);
    while (Date.now() < deadline) {
      const state = snapshot(st);
      if (!state.inProgress && state.pending === 0) return { ...state, drained: true };
      if (!state.inProgress && state.blockedUntil > Date.now()) {
        return { ...state, drained: false, blocked: true };
      }
      try {
        if (!state.inProgress) st.sendNextConsolidatedTiming?.();
      } catch (_) {}
      await sleep(250);
    }
    return { ...snapshot(st), drained: false, timeout: true };
  };

  window.addEventListener('message', event => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== GUARD_SOURCE || !data.id) return;
    const reply = result => post({ type: `${data.type}-result`, id: data.id, ...result });
    if (data.type === 'drain') {
      drain(data.timeoutMs).then(reply, error => reply({ available: false, error: String(error) }));
    } else if (data.type === 'status') {
      reply(snapshot(getScreenTrack()));
    }
  });
})();
