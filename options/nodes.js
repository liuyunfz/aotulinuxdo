'use strict';

const byId = id => document.getElementById(id);
const key = 'linuxdoNodeList';
let nodes = [];
let route = {};
let pending = null;

function notify(message, error = false) {
  const notice = byId('notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

function render() {
  byId('connection').classList.toggle('active', route.owned);
  byId('route').textContent = route.owned ? (route.active || '本站代理规则已启用')
    : route.available ? '跟随浏览器原设置' : '已有代理或策略限制，无法接管';
  byId('restore').disabled = !route.owned;
  byId('forget').disabled = !nodes.length;
  const query = byId('filter').value.trim().toLowerCase();
  const matches = nodes.filter(node => (!byId('supported').checked || node.supported)
    && [node.name, node.type, node.host].some(text => text.toLowerCase().includes(query)));
  byId('count').textContent = matches.length + ' / ' + nodes.length;
  byId('empty').hidden = matches.length > 0;
  byId('empty').textContent = nodes.length ? '没有符合筛选条件的节点。' : '获取订阅后，在这里选择节点。';
  const rows = document.createDocumentFragment();
  for (const node of matches) {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const name = document.createElement('b');
    name.textContent = node.name;
    const address = document.createElement('small');
    address.textContent = node.type.toUpperCase() + ' · ' + node.host + ':' + node.port;
    info.append(name, address);
    row.append(info);
    if (node.supported && Routing.directive(node) !== route.active) {
      const use = document.createElement('button');
      use.textContent = '使用';
      use.disabled = !route.owned && !route.available;
      use.addEventListener('click', () => confirmNode(node));
      row.append(use);
    } else {
      const label = document.createElement('span');
      label.className = node.supported ? 'current' : 'hint';
      label.textContent = node.supported ? '已应用' : node.auth ? '需客户端认证' : '需本地客户端';
      row.append(label);
    }
    rows.append(row);
  }
  byId('list').replaceChildren(rows);
}

async function refresh() {
  try {
    route = await Routing.status();
    render();
  } catch { notify('无法读取代理配置，请检查扩展是否启用并具有代理权限。', true); }
}

function confirmNode(node) {
  if (!route.owned && !route.available) return notify('已有代理或策略限制，未修改网络设置。', true);
  pending = node;
  byId('target').textContent = Routing.directive(node);
  byId('confirm').returnValue = 'cancel';
  byId('confirm').showModal();
}

byId('confirm').addEventListener('close', async () => {
  const node = pending;
  pending = null;
  if (!node || byId('confirm').returnValue !== 'apply') return;
  try {
    await Routing.apply(node);
    notify('规则已应用。请重新打开 Linux.do 页面，检查连接。');
  } catch (error) { notify(error.message, true); }
  await refresh();
});

byId('restore').addEventListener('click', async () => {
  try {
    await Routing.clear();
    notify('已撤销助手的代理规则。');
  } catch (error) { notify(error.message, true); }
  await refresh();
});

byId('local').addEventListener('submit', event => {
  event.preventDefault();
  confirmNode({ type: byId('protocol').value, host: '127.0.0.1', port: byId('port').value, supported: true });
});

byId('subscribe').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button');
  submit.disabled = true;
  const url = byId('url').value.trim();
  byId('url').value = '';
  notify('正在获取订阅…');
  try {
    const next = await Subscription.download(url);
    await chrome.storage.session.set({ [key]: next });
    nodes = next;
    byId('filter').value = '';
    byId('supported').checked = false;
    render();
    notify('已获取 ' + nodes.length + ' 个节点，其中 ' + nodes.filter(n => n.supported).length +
      ' 个可直接使用。' + (nodes.length === 2000 ? '列表最多保留 2000 个节点。' : ''));
  } catch (error) {
    // Avoid displaying extension API exceptions containing the submitted URL.
    const known = /^(请使用|未获得|订阅请求失败|获取超时|无法获取订阅|订阅超过|未识别到|订阅内容为空)/;
    notify(known.test(error.message) ? error.message : '获取失败，请检查订阅授权或缩小列表后重试。', true);
  } finally {
    submit.disabled = false;
  }
});

byId('forget').addEventListener('click', async () => {
  try {
    await chrome.storage.session.remove(key);
  } catch {
    notify('无法清空节点列表，请重试。', true);
    return;
  }
  nodes = [];
  render();
  notify('已清空列表。当前网络规则未变更。');
});
byId('filter').addEventListener('input', render);
byId('supported').addEventListener('change', render);
chrome.proxy.settings.onChange.addListener(refresh);
chrome.storage.session.get(key).then(result => {
  nodes = result[key] || [];
  return refresh();
}).catch(() => notify('无法读取本次会话的节点列表。', true));
