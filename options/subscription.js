'use strict';

// Only display metadata is retained. Never turn provider-supplied strings into PAC code.
const Subscription = (() => {
  const protocols = new Set(['http', 'https', 'socks4', 'socks5', 'ss', 'ssr', 'vmess',
    'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'wireguard', 'anytls', 'snell']);
  const aliases = new Map([['socks', 'socks5'], ['hy2', 'hysteria2'], ['shadowsocks', 'ss']]);
  const defaults = { http: 80, https: 443, socks4: 1080, socks5: 1080 };
  const maxBytes = 2 * 1024 * 1024;

  function endpoint(server, port) {
    if (typeof server !== 'string' || !['string', 'number'].includes(typeof port) || !/^[0-9]{1,5}$/.test(String(port)) || +port < 1 || +port > 65535) return null;
    let host = server.trim();
    if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
    if (!host || host.length > 253 || /[\s@/?#%\\;*]/.test(host)) return null;
    try {
      host = new URL('http://' + host + '/').hostname;
      if (!/^\[[a-f0-9:]+\]$/.test(host) &&
          !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
      return { host, port: Number(port) };
    } catch { return null; }
  }

  function normalize(item) {
    if (!item || typeof item.type !== 'string') return null;
    const raw = item.type.toLowerCase();
    let type = aliases.get(raw) || raw;
    if (!protocols.has(type)) return null;
    const tls = item.tls === true || item.tls === 'true';
    if (type === 'http' && tls) type = 'https';
    const address = endpoint(item.server, item.port);
    if (!address) return null;
    const name = typeof item.name === 'string'
      ? item.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 100) : '';
    const auth = Object.hasOwn(defaults, type) &&
      [item.username, item.password, item.user, item.pass].some(value => value != null && value !== '' && value !== false);
    const supported = Object.hasOwn(defaults, type) && !auth && !(type.startsWith('socks') && tls);
    return { name: name || address.host, type, ...address, supported, auth };
  }

  function decode(text) {
    const base64 = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
  }

  function parseLine(line) {
    const scheme = line.match(/^([a-z0-9]+):\/\/(.+)$/i);
    if (!scheme) return null;
    const type = scheme[1].toLowerCase();
    const rest = scheme[2];
    if (type === 'vmess' && !rest.includes('@')) {
      const data = JSON.parse(decode(rest.split('#')[0]));
      return normalize({ type, name: data.ps, server: data.add, port: data.port });
    }
    if (type === 'ssr') {
      const data = decode(rest.split('#')[0]);
      const fields = data.split('/?')[0].split(':');
      const remarks = new URLSearchParams(data.split('/?')[1]).get('remarks');
      return normalize({ type, server: fields[0], port: fields[1], name: remarks ? decode(remarks) : '' });
    }
    let body = rest.split(/[?#]/)[0];
    if (type === 'ss' && !body.includes('@')) body = decode(body);
    // A web link with a path is not a proxy endpoint.
    if (Object.hasOwn(defaults, type) || type === 'socks') {
      if (body.endsWith('/')) body = body.slice(0, -1);
      if (body.includes('/')) return null;
    }
    const authority = body.split('/')[0];
    const server = authority.slice(authority.lastIndexOf('@') + 1);
    const match = server.match(/^(\[[a-f\d:]+\]|[^:]+)(?::(\d+))?$/i);
    if (!match) return null;
    const name = line.includes('#') ? decodeURIComponent(line.slice(line.indexOf('#') + 1)) : '';
    return normalize({ type, name, server: match[1], port: match[2] || defaults[type] || (type === 'socks' ? 1080 : null),
      user: authority.includes('@') && ['http','https','socks','socks4','socks5'].includes(type) });
  }

  function parse(raw) {
    let text = raw.trim();
    if (/^[a-z0-9+/_=\s-]+$/i.test(text)) {
      try { text = decode(text).trim(); } catch { return []; }
    }
    const nodes = new Map();
    const add = node => {
      if (!node || nodes.size >= 2000) return;
      const id = JSON.stringify([node.name, node.type, node.host, node.port, node.supported]);
      nodes.set(id, node);
    };
    if (/^(?:\{|\[)|^\s*["']?proxies["']?\s*:/m.test(text)) {
      try {
        const data = jsyaml.load(text, { schema: jsyaml.JSON_SCHEMA, maxDepth: 32 });
        const entries = Array.isArray(data) ? data : data?.proxies;
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            try { add(typeof entry === 'string' ? parseLine(entry) : normalize(entry)); } catch { continue; }
            if (nodes.size >= 2000) break;
          }
        }
      } catch { return []; }
    } else {
      for (const line of text.split(/\r?\n/)) {
        try { add(parseLine(line.trim())); } catch { /* Ignore one malformed link. */ }
        if (nodes.size >= 2000) break;
      }
    }
    return [...nodes.values()];
  }

  async function readBody(response) {
    if (!response.ok) throw new Error('订阅请求失败（HTTP ' + response.status + '）');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('订阅内容为空');
    const decoder = new TextDecoder();
    let text = '', size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('订阅超过 2 MiB，请缩小订阅范围');
      }
      text += decoder.decode(value, { stream: true });
    }
  }

  async function download(input, permissions = (globalThis.browser ?? chrome).permissions) {
    let url;
    try { url = new URL(input); } catch {}
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hostname.includes('*')) {
      throw new Error('请使用不含用户名和密码的 HTTPS 订阅地址');
    }
    const permission = { origins: ['https://' + url.hostname + '/*'] };
    // Firefox requires request() to run synchronously within the click handler.
    // Chrome can skip the prompt when an origin is already granted.
    let granted, allowed;
    if (globalThis.browser?.proxy?.onRequest) {
      [granted, allowed] = await Promise.all([permissions.contains(permission), permissions.request(permission)]);
    } else {
      granted = await permissions.contains(permission);
      allowed = granted || await permissions.request(permission);
    }
    if (!allowed) throw new Error('未获得订阅域名访问权限');
    try {
      const response = await fetch(url.href, {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(15000)
      });
      const nodes = parse(await readBody(response));
      if (!nodes.length) throw new Error('未识别到有效节点，请检查订阅格式或有效期');
      return nodes;
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('获取超时，请稍后重试');
      if (error instanceof TypeError) throw new Error('无法获取订阅，请检查网络并使用无跳转的最终地址');
      throw error;
    } finally {
      if (!granted) await permissions.remove(permission);
    }
  }

  return { parse, endpoint, download };
})();
