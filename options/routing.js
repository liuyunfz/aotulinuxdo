'use strict';

const Routing = globalThis.browser?.proxy?.onRequest ? SiteProxy : (() => {
  const pacNames = { http: 'PROXY', https: 'HTTPS', socks4: 'SOCKS4', socks5: 'SOCKS5' };
  const ports = { http: 80, https: 443, socks4: 1080, socks5: 1080 };
  const scope = 'regular_only';
  const marker = '// linuxdo-site-v2 ';
  const unsupported = '无法完整保留现有代理规则，未覆盖原设置。';

  function directive(node) {
    const address = Subscription.endpoint(node.host, node.port);
    if (!node.supported || node.auth || !Object.hasOwn(pacNames, node.type) || !address) {
      throw new Error('此节点不能直接用于浏览器');
    }
    return pacNames[node.type] + ' ' + address.host + ':' + address.port;
  }

  function server(proxy) {
    if (proxy === undefined) return null;
    const type = proxy.scheme ?? 'http';
    return directive({ host: proxy.host, port: proxy.port ?? ports[type], type, supported: true });
  }

  // Only compile the subset of fixed rules that can be represented without guessing.
  function fallback(value) {
    if (value.mode === 'direct') return { direct: true };
    if (value.mode !== 'fixed_servers' || !value.rules) throw new Error(unsupported);
    const rules = value.rules;
    const valid = ['singleProxy', 'proxyForHttp', 'proxyForHttps', 'proxyForFtp', 'fallbackProxy', 'bypassList'];
    if (Object.keys(rules).some(k => !valid.includes(k))) throw new Error(unsupported);
    const single = server(rules.singleProxy);
    const other = server(rules.fallbackProxy);
    const http = server(rules.proxyForHttp);
    const https = server(rules.proxyForHttps);
    const ftp = server(rules.proxyForFtp);
    if (single ? (other || http || https || ftp) : !(other || http || https || ftp)) throw new Error(unsupported);
    const bypass = (rules.bypassList ?? []).map(pattern => {
      const rule = pattern.toLowerCase();
      if (rule === '<local>') return rule;
      // Reject CIDR, schemes, ports, IP ranges and <-loopback> instead of silently dropping them.
      if (!/^(?:\*\.?|\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(rule) || /^[\d.]+$/.test(rule)) {
        throw new Error(unsupported);
      }
      return rule.startsWith('.') ? '*' + rule : rule;
    });
    return {
      bypass,
      http: single || http || other || 'DIRECT',
      https: single || https || other || 'DIRECT',
      ftp: single || ftp || other || 'DIRECT',
      ws: single || other || https || http || 'DIRECT',
      other: single || other || 'DIRECT'
    };
  }

  function build(target, base) {
    // Save the normalized fallback in the PAC itself so switching nodes after a
    // restart cannot accidentally turn the previous selection into the fallback.
    const source = marker + JSON.stringify({ target, base });
    const tail = base.direct ? 'return "DIRECT";' : `var original = ${JSON.stringify(base)};
  for (var i = 0; i < original.bypass.length; i++) {
    var rule = original.bypass[i];
    if (rule === "<local>" ? host.indexOf(".") < 0 && host.indexOf(":") < 0 : shExpMatch(host, rule)) return "DIRECT";
  }
  var scheme = url.substring(0, url.indexOf(":")).toLowerCase();
  if (scheme === "ws" || scheme === "wss") return original.ws;
  if (scheme === "http" || scheme === "https" || scheme === "ftp") return original[scheme];
  return original.other;`;
    return `${source}
function FindProxyForURL(url, host) {
  host = host.toLowerCase();
  var name = host.charAt(host.length - 1) === "." ? host.slice(0, -1) : host;
  var domains = ${JSON.stringify(LinuxDoSites.domains)};
  for (var j = 0; j < domains.length; j++) {
    var domain = domains[j];
    if (name === domain || name.slice(-domain.length - 1) === "." + domain) return ${JSON.stringify(target)};
  }
  ${tail}
}`;
  }

  function pac(node, value) {
    return build(directive(node), fallback(value));
  }

  function parseOwnRule(data) {
    if (!data.startsWith(marker)) return null;
    try {
      const saved = JSON.parse(data.slice(marker.length, data.indexOf('\n')));
      return build(saved.target, saved.base) === data ? saved : null;
    } catch { return null; }
  }

  function setting(method, details) {
    return new Promise((resolve, reject) => {
      chrome.proxy.settings[method](details, result => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error('浏览器拒绝了代理设置，请检查扩展权限'));
        else resolve(result);
      });
    });
  }

  async function status() {
    const { value, levelOfControl } = await setting('get', { incognito: false });
    const owned = levelOfControl === 'controlled_by_this_extension';
    const data = owned ? value.pacScript?.data || '' : '';
    const saved = parseOwnRule(data);
    let base = saved?.base;
    let reason = '';
    let system = false;
    if (owned && !saved) {
      reason = '请先恢复原设置，再重新选择节点。';
    } else if (!owned) {
      if (levelOfControl !== 'controllable_by_this_extension') {
        reason = '代理由其他扩展或策略控制，未覆盖原设置。';
      } else if (value.mode === 'system') {
        system = true;
        reason = '跟随系统，无法自动读取原规则，未覆盖原设置。';
      } else {
        try { base = fallback(value); } catch { reason = unsupported; }
      }
    }
    return { owned, available: !!base, system, data, base, reason, active: saved?.target || null };
  }

  async function apply(node, confirmedDirect = false) {
    const current = await status();
    const base = current.system && confirmedDirect === true
      ? { direct: true, confirmedDirect: true }
      : current.base;
    if (!base) throw new Error(current.reason);
    const data = build(directive(node), base);
    await setting('set', { scope, value: { mode: 'pac_script', pacScript: { data, mandatory: true } } });
    const updated = await status();
    if (!updated.owned || updated.data !== data) {
      await setting('clear', { scope });
      throw new Error('代理规则未生效，已撤销本次设置');
    }
  }

  async function clear() {
    await setting('clear', { scope });
    if ((await status()).owned) throw new Error('浏览器未能恢复原设置');
  }

  return { status, apply, clear, directive, pac };
})();
