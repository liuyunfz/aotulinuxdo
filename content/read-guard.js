// 运行在扩展隔离世界。接收 page-hook.js 转发的阅读接口观测结果，
// 判断“阅读增量是否真的生效”，并在限流 / 挑战 / 无效阅读时给出暂停决策。
(() => {
  'use strict';

  const HOOK_SOURCE = 'aotulinuxdo-page-hook';
  const GUARD_SOURCE = 'aotulinuxdo-read-guard';
  const STATE_KEY = 'autolinuxdo_read_guard_v1';

  const SECOND = 1000;
  const MINUTE = 60 * SECOND;

  const DEFAULTS = Object.freeze({
    // 429 未给出 Retry-After 时的保底冷却
    rateLimitFallbackMs: 10 * MINUTE,
    // 冷却结束后 STREAK_WINDOW 内再次被限流，视为连续限流并指数退避
    streakWindowMs: 20 * MINUTE,
    streakBaseMs: 2 * MINUTE,
    maxCooldownMs: 60 * MINUTE,
    // 连续多少帖没有任何成功的 timings 才判定为“无效阅读”
    noEffectTopicLimit: 3,
    noEffectCooldownMs: 5 * MINUTE,
    // 连续多少帖服务端 last_read_post_number 未推进才判定为“静默限流”
    silentFailLimit: 2,
    silentCooldownMs: 10 * MINUTE,
    // timings 连续 5xx / 网络错误次数
    serverErrorLimit: 3,
    serverErrorCooldownMs: 2 * MINUTE,
    // 连续触发多少次自动冷却后放弃自动恢复，交给用户
    maxAutoResumeStreak: 5,
    drainTimeoutMs: 8 * SECOND,
    verifyTimeoutMs: 10 * SECOND
  });

  // 只有全局限流（按 IP / 用户）会影响所有请求；其它 429（例如点赞次数）不应停止阅读
  const GLOBAL_LIMIT_CODE_RE = /^(ip|id|user|global)[_-]/i;
  const LOCAL_REASONS = new Set(['server_error', 'no_effect', 'silent_throttle']);

  // 相同截止时间也可能来自不同的 429。确认重试只针对用户看到的那一次。
  const blockTime = state => state.history?.at(-1)?.at || 0;

  // 只观察阅读上报的 429。其他接口、账号限制和人工验证必须独立处理。
  function canObserveRecovery(state) {
    const d = state.detail;
    return state.blockedUntil > now() && !state.manualOnly && !state.verificationRequired &&
      d?.status === 429 && /^\/topics\/timings\/?$/.test(d.path) && !d.source &&
      (state.reason === 'rate_limit' || (state.reason === 'global_rate_limit' && /^ip[_-]/i.test(d.errorCode))) &&
      !/^(user|id|global)[_-]/i.test(d.errorCode || '') && !state.otherLimit;
  }

  const REASON_TEXT = Object.freeze({
    rate_limit: '阅读接口被限流（429）',
    global_rate_limit: '站点全局限流（429）',
    challenge: 'Cloudflare 人机验证',
    silent_throttle: '阅读未被服务端计入（疑似静默限流）',
    no_effect: '连续多帖没有成功上报阅读',
    server_error: '阅读接口连续出错'
  });

  const now = () => Date.now();
  const jitter = (ms, ratio = 0.1) => Math.round(ms + ms * ratio * Math.random());

  function retrySeconds(value) {
    if (!value) return 0;
    const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - now()) / SECOND;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  // 只根据实际响应标注限流范围。旧版在缺少错误码时推测的 scope 不可靠。
  function describe(reason, detail) {
    const d = detail || {};
    if (d.source === 'screen-track') return '站点阅读队列暂停发送';
    if (reason === 'challenge') return '请完成网页验证后手动开始';
    if (LOCAL_REASONS.has(reason)) {
      const cause = d.hint || (d.status ? 'HTTP ' + d.status : reason === 'server_error' ? '网络请求失败' : '');
      return ['助手本地暂停', cause].filter(Boolean).join(' · ');
    }
    const code = String(d.errorCode || '').slice(0, 80);
    const scope = /^ip[_-]/i.test(code) ? '按 IP 限流'
      : /^(user|id)[_-]/i.test(code) ? '按账号限流'
      : /^global[_-]/i.test(code) ? '全站限流' : '限流范围未知';
    const endpoint = d.source === 'verify' ? '已读进度校验' : d.path;
    const hints = [];
    if (d.retryAfter) hints.push('Retry-After ' + (/^\d+$/.test(d.retryAfter) ? d.retryAfter + ' 秒' : String(d.retryAfter).slice(0, 40)));
    if (d.waitSeconds) hints.push('wait_seconds ' + d.waitSeconds + ' 秒');
    return [[endpoint, scope, code].filter(Boolean).join(' · '), hints.join(' · ') || '未记录等待参数，按已保存的截止时间恢复'].join('\n');
  }

  class ReadGuard {
    constructor(options = {}) {
      this.options = { ...DEFAULTS, ...(options.config || {}) };
      this.onBlock = typeof options.onBlock === 'function' ? options.onBlock : () => {};
      this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
      this.onRetryElsewhere = options.onRetryElsewhere || (() => {});
      this.onRecovery = options.onRecovery || (() => {});
      this.fetchImpl = options.fetch || ((...args) => fetch(...args));
      this.baseUrl = options.baseUrl || window.location.origin;
      this.verifyEnabled = options.verifyEnabled !== false;

      this.topicStats = new Map();
      this.pendingReplies = new Map();
      this.serverErrorCount = 0;
      this.hookSeen = false;
      this.state = this.loadState();
      this.exitCheck = null;
      this.lastReport = null;

      // 同源标签页同步暂停，避免其它已打开的页面继续自动阅读。
      this._onStorage = event => {
        if (event.key !== STATE_KEY) return;
        const shared = this.loadState();
        if (this.getStatus().canRetry429 && shared.releasedUntil === this.state.blockedUntil &&
            !shared.blockedUntil && ['manual429', 'reported'].includes(shared.releaseKind) &&
            blockTime(shared) === blockTime(this.state)) {
          this.state = shared;
          this.exitCheck = null;
          this.lastReport = null;
          if (shared.releaseKind === 'reported') this.onRecovery();
          else this.onRetryElsewhere();
          return;
        }
        if (this.getStatus().canSkipLocal && shared.releasedUntil === this.state.blockedUntil && !shared.blockedUntil) {
          this.state = shared;
          return;
        }
        if (shared.blockedUntil <= now() && !shared.manualOnly) return;
        const replacesLocal = LOCAL_REASONS.has(this.state.reason) && !LOCAL_REASONS.has(shared.reason);
        const newer = blockTime(shared) > blockTime(this.state);
        if (!replacesLocal && shared.blockedUntil <= this.state.blockedUntil && !shared.manualOnly && !newer) return;
        if (this.isBlocked() && !LOCAL_REASONS.has(this.state.reason) && LOCAL_REASONS.has(shared.reason)) return;
        shared.blockedUntil = Math.max(shared.blockedUntil, this.state.blockedUntil);
        shared.manualOnly ||= this.state.manualOnly;
        this.state = shared;
        this.exitCheck = null;
        this.lastReport = null;
        this.onBlock(this.getStatus());
      };
      window.addEventListener('storage', this._onStorage);
      this._onMessage = event => this.handleMessage(event);
      window.addEventListener('message', this._onMessage);
    }

    // ---------- 持久化 ----------
    loadState() {
      const empty = {
        blockedUntil: 0,
        reason: null,
        detail: null,
        manualOnly: false,
        streak: 0,
        lastBlockEndsAt: 0,
        noEffectStreak: 0,
        silentFailStreak: 0,
        history: []
      };
      try {
        const raw = localStorage.getItem(STATE_KEY);
        if (!raw) return empty;
        const state = { ...empty, ...JSON.parse(raw) };
        // 旧版保留最长截止时间，但 detail 可能来自稍后一次更短的响应。
        if (state.blockedUntil > now() && !state.manualOnly && Array.isArray(state.history)) {
          const entry = state.history.find(item => item?.reason === state.reason &&
            item.at + item.cooldown === state.blockedUntil && item.detail);
          if (entry) state.detail = entry.detail;
        }
        return state;
      } catch (_) {
        return empty;
      }
    }

    saveState() {
      try {
        this.state.history = (this.state.history || []).slice(-20);
        localStorage.setItem(STATE_KEY, JSON.stringify(this.state));
      } catch (_) {}
    }

    // ---------- 状态查询 ----------
    getStatus() {
      const remainingMs = Math.max(0, (this.state.blockedUntil || 0) - now());
      const blocked = this.state.manualOnly || remainingMs > 0;
      return {
        blocked,
        reason: blocked ? this.state.reason : null,
        reasonText: !blocked ? null : this.state.detail?.source === 'screen-track' ? '阅读队列正在等待'
          : this.state.detail?.source === 'verify' && this.state.reason !== 'challenge' ? '已读校验被限流（429）'
          : REASON_TEXT[this.state.reason] || '阅读已暂停',
        explanation: blocked ? describe(this.state.reason, this.state.detail) : '',
        canSkipLocal: remainingMs > 0 && LOCAL_REASONS.has(this.state.reason),
        canRetry429: remainingMs > 0 && ['rate_limit', 'global_rate_limit'].includes(this.state.reason) &&
          this.state.detail?.status === 429 && !this.state.verificationRequired,
        blockTime: blockTime(this.state),
        lastReport: this.lastReport,
        observingRecovery: canObserveRecovery(this.state),
        exitChanged: !!this.exitCheck?.changedAt,
        remainingMs,
        blockedUntil: this.state.blockedUntil || 0,
        manualOnly: !!this.state.manualOnly,
        autoResume: blocked && !this.state.manualOnly,
        streak: this.state.streak,
        detail: this.state.detail,
        hookSeen: this.hookSeen
      };
    }

    isBlocked() {
      return this.getStatus().blocked;
    }

    // 普通开始和出口检测不清除 429。单独的手动重试按钮确认后传入当时的状态。
    resetForManualStart({ skipLocal = false, retry429 = null } = {}) {
      const status = this.getStatus();
      const manualRetry = retry429 && status.canRetry429 && retry429.blockTime === status.blockTime &&
        retry429.blockedUntil === status.blockedUntil && retry429.reason === status.reason;
      if (retry429 && !manualRetry) return status;
      if ((skipLocal && status.canSkipLocal) || manualRetry) {
        const shared = this.loadState();
        // 确认框或网络请求返回时，另一个标签页可能已遇到新的限制。
        if (shared.blockedUntil !== this.state.blockedUntil || shared.reason !== this.state.reason ||
            shared.manualOnly !== this.state.manualOnly || blockTime(shared) !== status.blockTime || shared.verificationRequired) {
          if (shared.blockedUntil > now() || shared.manualOnly) this.state = shared;
          return this.getStatus();
        }
        this.state.releaseKind = manualRetry ? 'manual429' : 'local';
        this.state.releasedUntil = this.state.blockedUntil;
        this.state.blockedUntil = 0;
        this.state.lastBlockEndsAt = manualRetry ? now() : 0;
        if (!manualRetry) this.state.streak = 0;
        this.serverErrorCount = 0;
      }
      if (this.state.blockedUntil <= now()) {
        this.exitCheck = null;
        this.lastReport = null;
        this.state.verificationRequired = false;
        this.state.manualOnly = false;
        this.state.blockedUntil = 0;
        this.state.reason = null;
        this.state.detail = null;
        this.state.noEffectStreak = 0;
        this.state.silentFailStreak = 0;
        this.saveState();
      }
      return this.getStatus();
    }

    // 基准 IP 仅留在当前页内存。换网本身不触发重试，不向阅读接口发探测请求。
    async checkLocalNetwork() {
      const status = this.getStatus();
      if ((!status.canSkipLocal && !status.observingRecovery) || status.manualOnly || !document.hasFocus()) return false;
      if (this.exitCheck?.until !== status.blockedUntil) {
        this.exitCheck = { until: status.blockedUntil, next: 0, ip: null };
      }
      const check = this.exitCheck;
      if (now() < check.next) return false;
      check.next = now() + 30000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await this.fetchImpl(this.baseUrl + '/cdn-cgi/trace', {
          credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal
        });
        if (!response.ok) return false;
        const ip = (await response.text()).match(/^ip=([\da-f:.]+)\s*$/im)?.[1];
        if (!ip || (!ip.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) ||
            this.exitCheck !== check || this.state.blockedUntil !== check.until ||
            this.state.manualOnly || this.state.blockedUntil <= now()) return false;
        // 规范化 IPv6，避免同一地址的不同写法被当成换网。
        const host = new URL('https://' + (ip.includes(':') ? '[' + ip + ']' : ip)).hostname;
        check.ip ||= host;
        if (status.observingRecovery) {
          if (!canObserveRecovery(this.state)) return false;
          if (host === check.ip) check.changedAt = 0;
          else if (check.previous !== host) check.changedAt = now();
          check.previous = host;
          return false;
        }
        return check.ip !== host && !this.resetForManualStart({ skipLocal: true }).blocked;
      } catch (_) {
        return false;
      } finally {
        clearTimeout(timer);
      }
    }

    // 只接受换网后新发起、由同一站点正常接收的阅读上报。
    confirmRecovery(report) {
      const check = this.exitCheck;
      if (!check?.changedAt || !canObserveRecovery(this.state) || check.until !== this.state.blockedUntil ||
          !(report.startedAt > check.changedAt && report.startedAt <= report.at && report.at <= now()) ||
          !report.validReport || report.cfMitigated || !report.topicId || !(report.totalMs > 0) ||
          !report.postNumbers?.length || !this.lastReport) return;
      const shared = this.loadState();
      if (!canObserveRecovery(shared) || shared.blockedUntil !== check.until ||
          shared.detail.path !== report.path || blockTime(shared) !== blockTime(this.state)) return;
      this.state = {
        ...shared, releasedUntil: check.until, releaseKind: 'reported', blockedUntil: 0,
        lastBlockEndsAt: now(), reason: null, detail: null, noEffectStreak: 0, silentFailStreak: 0
      };
      this.exitCheck = null;
      this.lastReport = null;
      this.saveState();
      this.onRecovery();
    }

    // ---------- 判定 ----------
    block(reason, { waitMs = null, manualOnly = false, detail = null } = {}) {
      const t = now();
      const current = this.getStatus();
      if (current.blocked && !LOCAL_REASONS.has(current.reason) && LOCAL_REASONS.has(reason)) return current;

      // 冷却结束后不久又被限流 → 连续限流
      const isRepeat = this.state.lastBlockEndsAt && t - this.state.lastBlockEndsAt < this.options.streakWindowMs;
      const streak = current.blocked ? this.state.streak : (isRepeat ? this.state.streak + 1 : 1);

      let cooldown = 0;
      if (!manualOnly) {
        const base = waitMs && waitMs > 0 ? waitMs + 3 * SECOND : this.defaultCooldown(reason);
        const escalated = streak > 1
          ? Math.min(this.options.maxCooldownMs, this.options.streakBaseMs * 2 ** (streak - 2))
          : 0;
        // 本地退避上限不能截短服务器指定的等待时间。
        cooldown = Math.max(base, Math.min(this.options.maxCooldownMs, jitter(Math.max(base, escalated))));
      }

      const giveUp = !manualOnly && streak >= this.options.maxAutoResumeStreak;
      const blockedUntil = Math.max(this.state.blockedUntil || 0, manualOnly ? 0 : t + cooldown);
      // 较短的重复响应不能覆盖决定当前截止时间的原因。
      const keepReason = current.remainingMs > 0 && !manualOnly && current.blockedUntil > t + cooldown &&
        !LOCAL_REASONS.has(current.reason);
      // 同时存在不同限制时，单次阅读成功不能证明其它接口也已恢复。
      const otherLimit = current.blocked && !LOCAL_REASONS.has(current.reason) &&
        (!canObserveRecovery(this.state) || !canObserveRecovery({ reason, detail, blockedUntil }));
      this.exitCheck = null;
      this.lastReport = null;
      this.state = {
        ...this.state,
        reason: keepReason ? current.reason : reason,
        detail: keepReason ? current.detail : detail,
        releasedUntil: 0,
        otherLimit,
        releaseKind: null,
        verificationRequired: this.state.verificationRequired || current.reason === 'challenge' || reason === 'challenge',
        manualOnly: this.state.manualOnly || manualOnly || giveUp,
        blockedUntil,
        streak,
        lastBlockEndsAt: blockedUntil || t
      };
      this.state.history = [...this.state.history, { at: t, reason, cooldown, streak, detail }];
      this.saveState();

      const status = { ...this.getStatus(), gaveUp: giveUp };
      // 已处于同一冷却中的重复 429 只延长时间，不重复通知
      if (!current.blocked || current.reason !== status.reason || status.manualOnly !== current.manualOnly) {
        this.onBlock(status);
      }
      return status;
    }

    defaultCooldown(reason) {
      switch (reason) {
        case 'silent_throttle': return this.options.silentCooldownMs;
        case 'no_effect': return this.options.noEffectCooldownMs;
        case 'server_error': return this.options.serverErrorCooldownMs;
        default: return this.options.rateLimitFallbackMs;
      }
    }

    getTopicStats(topicId) {
      const key = String(topicId);
      if (!this.topicStats.has(key)) {
        this.topicStats.set(key, { ok: 0, failed: 0, rateLimited: 0, maxOkPost: 0, okPostCount: 0, lastStatus: null });
      }
      return this.topicStats.get(key);
    }

    handleMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== HOOK_SOURCE) return;
      this.hookSeen = true;

      if (data.id && this.pendingReplies.has(data.id)) {
        const resolve = this.pendingReplies.get(data.id);
        this.pendingReplies.delete(data.id);
        resolve(data);
        return;
      }
      if (data.type === 'request') this.handleRequest(data);
    }

    handleRequest(r) {
      this.onEvent(r);
      const waitSeconds = Math.max(retrySeconds(r.retryAfter), Number(r.waitSeconds) || 0);
      const waitMs = waitSeconds ? waitSeconds * SECOND : null;
      const detail = {
        path: r.path,
        status: r.status,
        retryAfter: r.retryAfter || null,
        waitSeconds: r.waitSeconds || null,
        errorCode: r.errorCode || null,
        topicId: r.topicId || null
      };

      if (r.status === 403 && r.cfMitigated) {
        this.block('challenge', { manualOnly: true, detail });
        return;
      }

      if (r.kind !== 'timings') {
        if (r.status === 429 && GLOBAL_LIMIT_CODE_RE.test(r.errorCode || '')) {
          this.block('global_rate_limit', { waitMs, detail });
        }
        return;
      }

      const stats = r.topicId ? this.getTopicStats(r.topicId) : null;
      if (stats) stats.lastStatus = r.status;

      // 普通 GET、跳转和限流前发出的迟到响应不能证明恢复。
      if (r.method === 'POST' && r.path === this.state.detail?.path && r.startedAt > blockTime(this.state) &&
          this.getStatus().canRetry429) {
        this.lastReport = r.status >= 200 && r.status < 300 && r.validReport && !r.cfMitigated
          ? { at: r.at, status: r.status } : null;
        if (this.lastReport) this.confirmRecovery(r);
      }

      if (r.status >= 200 && r.status < 300) {
        this.serverErrorCount = 0;
        if (stats) {
          stats.ok += 1;
          stats.okPostCount += (r.postNumbers || []).length;
          stats.maxOkPost = Math.max(stats.maxOkPost, ...(r.postNumbers || [0]));
        }
        return;
      }

      if (stats) stats.failed += 1;

      if (r.status === 429) {
        if (stats) stats.rateLimited += 1;
        this.block(GLOBAL_LIMIT_CODE_RE.test(r.errorCode || '') ? 'global_rate_limit' : 'rate_limit', { waitMs, detail });
        return;
      }

      if (r.status === 0 || r.status >= 500) {
        this.serverErrorCount += 1;
        if (this.serverErrorCount >= this.options.serverErrorLimit) {
          this.serverErrorCount = 0;
          this.block('server_error', { detail });
        }
      }
    }

    // ---------- 与页面主世界通信 ----------
    request(type, payload = {}, timeoutMs = 3000) {
      const id = `${type}-${now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          this.pendingReplies.delete(id);
          resolve({ available: false, timeout: true });
        }, timeoutMs);
        this.pendingReplies.set(id, data => {
          clearTimeout(timer);
          resolve(data);
        });
        window.postMessage({ source: GUARD_SOURCE, type, id, ...payload }, window.location.origin);
      });
    }

    drain(timeoutMs = this.options.drainTimeoutMs) {
      return this.request('drain', { timeoutMs }, timeoutMs + 2000);
    }

    // 读取服务端记录的 last_read_post_number，确认 timings 真正被计入
    async verifyTopic(topicId, expectedPost) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.verifyTimeoutMs);
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/t/${topicId}.json`, {
          credentials: 'include',
          headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          signal: controller.signal
        });
        if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After');
          const errorCode = response.headers.get('Discourse-Rate-Limit-Error-Code');
          let waitSeconds = null;
          try { waitSeconds = Number((await response.json())?.extras?.wait_seconds) || null; } catch (_) {}
          return { checked: false, rateLimited: true, retryAfter, errorCode, waitSeconds };
        }
        if (response.status === 403 && response.headers.get('cf-mitigated')) {
          return { checked: false, challenge: true };
        }
        if (!response.ok) return { checked: false, status: response.status };
        const data = await response.json();
        const lastRead = Number(data?.last_read_post_number);
        if (!Number.isFinite(lastRead)) return { checked: false, reason: 'no_field' };
        return { checked: true, ok: lastRead >= expectedPost, lastRead, expected: expectedPost };
      } catch (error) {
        return { checked: false, error: String(error) };
      } finally {
        clearTimeout(timer);
      }
    }

    // 离开当前帖之前调用：冲刷队列 → 检查是否被拦 → 校验服务端是否计入。
    // 返回 { proceed, effective, reason }：
    //   proceed=false  调用方应暂停（onBlock 已被触发）
    //   effective=false 本帖阅读未被计入，调用方不应把它记为已读
    async beforeLeaveTopic(topicId) {
      if (!topicId) return { proceed: true, effective: null };

      if (this.isBlocked()) return { proceed: false, effective: false, reason: this.state.reason };
      const queue = await this.drain();
      if (this.isBlocked()) return { proceed: false, effective: false, reason: this.state.reason, queue };

      if (queue.available && queue.blocked) {
        // Discourse 自己处于退避中（429/5xx 后），但我们还没收到 429 观测（例如 hook 晚于请求注入）
        const waitMs = Math.max(0, queue.blockedUntil - now());
        const status = this.block('rate_limit', { waitMs, detail: { source: 'screen-track', pending: queue.pending } });
        return { proceed: false, effective: false, reason: status.reason, queue };
      }

      const stats = this.getTopicStats(topicId);
      const undelivered = queue.available && (queue.pending > 0 || queue.inProgress);

      if (stats.ok === 0 || undelivered) {
        this.state.noEffectStreak = (this.state.noEffectStreak || 0) + 1;
        this.saveState();
        const hint = document.hasFocus() ? null : '页面未获得焦点，Discourse 不会累计阅读时间';
        if (this.state.noEffectStreak >= this.options.noEffectTopicLimit) {
          const status = this.block('no_effect', {
            detail: { topicId, noEffectStreak: this.state.noEffectStreak, hint, hookSeen: this.hookSeen, queue }
          });
          return { proceed: false, effective: false, reason: status.reason, hint };
        }
        return { proceed: true, effective: false, reason: 'no_timings', hint };
      }

      this.state.noEffectStreak = 0;

      if (this.verifyEnabled && stats.maxOkPost > 0) {
        const verdict = await this.verifyTopic(topicId, stats.maxOkPost);
        if (verdict.rateLimited) {
          const { retryAfter, waitSeconds, errorCode } = verdict;
          const waitMs = Math.max(retrySeconds(retryAfter), waitSeconds || 0) * SECOND;
          const status = this.block('global_rate_limit', { waitMs, detail: { topicId, source: 'verify', status: 429, retryAfter, waitSeconds, errorCode } });
          return { proceed: false, effective: null, reason: status.reason };
        }
        if (verdict.challenge) {
          const status = this.block('challenge', { manualOnly: true, detail: { topicId, source: 'verify' } });
          return { proceed: false, effective: null, reason: status.reason };
        }
        if (verdict.checked && !verdict.ok) {
          this.state.silentFailStreak = (this.state.silentFailStreak || 0) + 1;
          this.saveState();
          if (this.state.silentFailStreak >= this.options.silentFailLimit) {
            const status = this.block('silent_throttle', { detail: { topicId, ...verdict } });
            return { proceed: false, effective: false, reason: status.reason };
          }
          return { proceed: true, effective: false, reason: 'not_counted', verdict };
        }
        if (verdict.checked && verdict.ok) {
          this.state.silentFailStreak = 0;
          // 一帖完整生效，说明限流已经解除，重置连续计数
          this.state.streak = 0;
        }
      }

      this.saveState();
      return { proceed: true, effective: true, stats: { ...stats } };
    }

    destroy() {
      this.exitCheck = null;
      window.removeEventListener('message', this._onMessage);
      window.removeEventListener('storage', this._onStorage);
      this.pendingReplies.clear();
    }
  }

  ReadGuard.REASON_TEXT = REASON_TEXT;
  ReadGuard.DEFAULTS = DEFAULTS;
  window.AotuReadGuard = ReadGuard;
})();
