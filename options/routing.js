'use strict';

const Routing = (() => {
  const pacNames = { http: 'PROXY', https: 'HTTPS', socks4: 'SOCKS4', socks5: 'SOCKS5' };
  const scope = 'regular_only';

  function directive(node) {
    const address = Subscription.endpoint(node.host, node.port);
    if (!node.supported || node.auth || !Object.hasOwn(pacNames, node.type) || !address) {
      throw new Error('此节点不能直接用于浏览器');
    }
    return pacNames[node.type] + ' ' + address.host + ':' + address.port;
  }

  function pac(node) {
    const route = JSON.stringify(directive(node));
    return `function FindProxyForURL(url, host) {
  host = host.toLowerCase().replace(/\\.$/, "");
  if (host === "linux.do" || host.slice(-9) === ".linux.do") return ${route};
  return "DIRECT";
}`;
  }

  // Use callbacks for ChromeSetting compatibility on Chrome 111.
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
    const available = levelOfControl === 'controllable_by_this_extension' && ['system', 'direct'].includes(value.mode);
    const data = owned ? value.pacScript?.data || '' : '';
    const active = data.match(/return "(PROXY|HTTPS|SOCKS4|SOCKS5) ([a-z\d.\[\]:-]+)";/i);
    return { owned, available, data, active: active ? active[1] + ' ' + active[2] : null };
  }

  async function apply(node) {
    const data = pac(node);
    const current = await status();
    if (!current.owned && !current.available) throw new Error('已有代理配置或浏览器策略，未覆盖原设置');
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
