'use strict';

// Firefox has a per-request API. Never write browser.proxy.settings here.
const SiteProxy = (() => {
  const key = 'linuxdoSiteProxy';
  const labels = { http: 'PROXY', https: 'HTTPS', socks4: 'SOCKS4', socks5: 'SOCKS5' };

  function endpoint(node) {
    if (!node?.supported || node.auth || !Object.hasOwn(labels, node.type)) throw new Error('此协议不能直连');
    const address = Subscription.endpoint(node.host, node.port);
    if (!address) throw new Error('无效的代理地址');
    return { ...address, type: node.type, supported: true };
  }

  function directive(node) {
    const { host, port, type } = endpoint(node);
    return labels[type] + ' ' + host + ':' + port;
  }

  async function selected() {
    const saved = (await browser.storage.local.get(key))[key];
    return saved && endpoint(saved);
  }

  async function handle(request) {
    const url = new URL(request.url);
    if (request.incognito || url.protocol !== 'https:' || !LinuxDoSites.matches(url.hostname)) return undefined;
    const node = await selected();
    if (!node) return undefined;
    const type = node.type === 'socks5' ? 'socks' : node.type;
    const proxy = { type, host: node.host, port: node.port };
    if (type === 'socks') proxy.proxyDNS = true;
    // Do not implicitly retry a failed site connection through a different proxy.
    return [proxy, null];
  }

  async function status() {
    const node = await selected();
    const available = await browser.permissions.contains({ origins: LinuxDoSites.patterns });
    return {
      available, owned: !!node, active: node ? directive(node) : null, perRequest: true,
      reason: available ? '' : '请允许扩展访问 linux.do 和 ldstatic.com 及其子域名。'
    };
  }

  const apply = async node => {
    if (!(await status()).available) throw new Error('缺少 Linux.do 站点权限');
    await browser.storage.local.set({ [key]: endpoint(node) });
  };
  const clear = () => browser.storage.local.remove(key);
  return { status, apply, clear, directive, handle };
})();
