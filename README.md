# aotulinuxdo

简体中文 · [English](README_EN.md)

面向 [Linux.do](https://linux.do/) 的本地 Google Chrome 阅读助手，由增强版用户脚本迁移而来。采用 Manifest V3（Chrome 扩展配置格式），无需油猴或编译。

基于 [huades/aotulinuxdo](https://github.com/huades/aotulinuxdo) 2.6.6 开发。

## 功能

- 从「节点」打开扩展选项，导入订阅并为 Linux.do 手动选择代理，也可以连接本地代理客户端。
- 阅读上报遇到 429 时暂停，默认按服务端提示等待。阅读面板显示原因、剩余时长和预计重试时间，支持手动重试。
- 点击扩展图标，在新标签打开 Linux.do。
- 自动阅读、平滑滚动、停顿、阅读计时与历史记录。
- 可选自动点赞，支持点赞模式及最低点赞数配置。
- 使用页面 Pointer/Mouse 事件操作链接与按钮；不申请 `chrome.debugger`，不模拟硬件级可信鼠标事件。
- Lv2 及以上读取 Connect 账户条件，区分实际等级与目标等级。
- 紧凑账号面板：表情图标、细进度条、更新时间与昨日变化。昨日比较需要已保存的同等级、同统计范围记录。
- 刷新失败保留同一账号上次成功的数据；账号缓存隔离，等级接口遇到 429 时进入冷却。

## 环境与安装

适用于 Chrome 111+ 或近期的 Chromium 版 Edge。账号功能需要登录 Linux.do。

1. 在本仓库点击 **Code → Download ZIP**，将压缩包解压到固定文件夹。
2. 打开 `chrome://extensions/` 或 `edge://extensions/`。
3. 开启右上角 **开发者模式**，点击 **加载已解压的扩展程序**。
4. 选择包含 `manifest.json` 的文件夹，不是外层目录或 ZIP 文件。
5. 打开并刷新 [Linux.do](https://linux.do/)，看到助手面板即加载成功。

更新时替换本地源码，在扩展管理页点击 **重新加载**，再刷新论坛页面。无需 Node.js、API Key 或手动修改配置文件。

## 2.7.5 阅读冷却

- 阅读上报返回 429 后，助手会在当前页面有焦点时每 30 秒通过同站点的 `/cdn-cgi/trace` 检查出口。IP 只保存在当前页内存中，刷新或打开新页面会重新建立基准。
- 检测到出口变化后，面板提示“等待下一次阅读上报成功”。同一页面在此后正常发出的 `POST /topics/timings` 收到有效的 2xx 响应时，助手会结束本次倒计时，同步到同站点的标签页。仅原先预约或暂停待恢复的页面会继续阅读。助手不会发送测试阅读记录。
- 如果页面没有新的上报，或存在账号限制、全站限制、人机验证、连续多次失败需手动开始等情况，原有等待条件仍然生效。

- 遇到 429 时，点击“跳过 429 冷却并重试”并确认，可清除助手记录的本次倒计时，在当前标签页重新开始阅读。取消不改变原预约。重试不会修改服务端限制，若再次收到 429 会重新暂停。
- 如果冷却期间本页同一阅读接口的后续上报收到成功响应，面板会显示 HTTP 状态码和时间。打开网页、登录跳转和之前已发出的请求不算恢复证据。成功响应不保证已读进度已经计入，助手仍会校验进度。

- 阅读面板显示触发暂停的接口、响应码、服务端等待参数、剩余时长和本地预计重试时间。缺少明确的限流错误码时显示“限流范围未知”。
- 自动阅读中遇到冷却，会在到期后恢复。点击“取消自动恢复”可以停止预约。暂停时可点击“到期自动开始阅读”重新预约，需保留该标签页。验证提示或连续五次暂停需要手动开始。
- 连续请求失败、无上报或已读进度未推进引发的本地暂停，可以确认后手动跳过。这类本地暂停允许自动恢复时，检测到出口变化即可结束本地等待。检测失败时继续倒计时。
- 站点阅读队列退避和人机验证保留各自的恢复条件。助手不会自动切换节点。

## 2.7.2 节点切换

**首次访问**　如果还打不开论坛，在浏览器扩展管理页进入小助手的「详细信息 → 扩展选项」。论坛内也可从「节点」标签或「订阅与节点」折叠栏进入。加载本分支时，请先停用旧版，避免两个助手同时运行。

1. 在扩展选项页输入可信的 HTTPS 订阅地址，点击「获取节点」并授权该域名。使用无需重定向的最终地址。支持 Clash YAML 的 `proxies` 列表、同结构 JSON、逐行链接和 Base64 链接列表。单次最多 2 MiB，保留前 2000 个不同节点。
2. 按名称、地址或协议查找节点。无需认证的 HTTP、HTTPS、SOCKS4 和 SOCKS5 节点可点击「使用」。核对目标和影响后点击「确认应用」，重新打开论坛。页面显示的「已应用」只说明浏览器已接受规则，不能保证远端节点可用。
3. **VLESS、Trojan、SS 和 VMess 仅可识别，纯扩展无法直连。** 这些节点会显示「协议不支持直连」。勾选「仅可直接使用」可隐藏它们。使用可直连的节点无需安装本地组件。已有本机 HTTP 或 SOCKS5 代理时，也可选填其监听端口。
4. 点击「恢复原设置」即可撤销本扩展的规则。切换、清空列表和重新打开页面均不会缩短站点要求的等待时间。

### Linux.do 域名与图片资源共用所选节点

普通窗口内，`linux.do`、`ldstatic.com` 及其所有子域名使用同一节点，包括 `connect.linux.do` 和图片域名 `cdn3.ldstatic.com`。按目标主机名分流，其他页面请求这些域名时也会使用该节点。外站（包括 `idcflare.com`）保留原有路径。无痕窗口不应用新规则。升级时助手会撤销本扩展的 2.7.0 和 2.7.1 旧规则，请重新选择节点。

**为什么没有内置 Wasm 内核？** [扩展安全策略](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy)允许按需启用 WebAssembly，但 [Direct Sockets](https://developer.chrome.com/docs/iwa/direct-sockets) 面向隔离式 Web 应用。普通扩展无法监听本地 TCP 代理端口，也不能把浏览器代理配置指向一个 Wasm 函数。仅编译 sing-box 或 Xray 无法补齐这两个环节。

| 原代理配置 | Chrome / Edge 行为 |
| --- | --- |
| 明确直连 | 保持外站直连 |
| 可读取的固定代理 | 用 PAC 保留原固定代理、分协议规则与支持的域名例外。切换节点时继续沿用初始配置 |
| 跟随系统 | 默认不写入。仅在确认系统原本全部直连、未启用 PAC 或自动检测时，可勾选确认项。浏览器重启会撤销这条临时规则，切换网络或启用系统代理前请先手动恢复 |
| 其他 PAC、自动检测、复杂例外、其他扩展或策略控制 | 拒绝接管，原设置不变 |

[Chrome 的代理接口](https://developer.chrome.com/docs/extensions/reference/api/proxy) 使用整份配置，不能在 PAC 中将其余请求交回系统解析。固定规则支持常见域名、前导通配符和 `<local>`。遇到 CIDR、端口或协议限制等无法完整复制的例外时不应用。

**Firefox 140+ 测试包** 使用 [proxy.onRequest](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/proxy/onRequest) 处理上述两个域名及其子域名的 HTTPS 请求，无需改动全局代理配置。可在 `about:debugging#/runtime/this-firefox` 中临时加载解压后的 Firefox 包中的 `manifest.json`。该包未签名，尚未在 Firefox 实机验证。请允许扩展访问两个域名及其子域名。

**隐私**　只在扩展选项页输入订阅地址。订阅请求不携带 Cookie，不跟随重定向。扩展不保存订阅地址、响应原文和认证字段，只在 `chrome.storage.session` 中缓存名称、协议、主机、端口与兼容性标记。关闭浏览器后列表清空。Chrome / Edge 会在 PAC 中保留所选端点和原代理规则。Firefox 将所选端点保存在扩展本地存储中。点击「恢复原设置」可移除所选端点。请勿将含令牌的链接或包含隐私信息的节点名称发到公开仓库。

## 配置与使用

1. 在 **设置** 标签调整阅读速度、范围和数量等选项。
2. 在 **阅读** 标签设置点赞模式和最低点赞数；最低点赞数默认 `5`。自动点赞是可选功能，请按需启用。
3. 点击 **开始阅读**，面板显示阅读状态及计时；点击停止可结束当前阅读。
4. 在 **账号** 标签查看条件及更新时间，点击 **刷新** 手动更新。
5. 点击面板右上角的 GitHub 图标可打开本仓库。

### “近100日浏览”更新规则

该数字读取账户信息中“浏览帖子”的当前值：`18142/20000` 只取左侧 `18142`，不把升级门槛当成浏览数。

| 场景 | 更新数字 |
| --- | --- |
| 点击开始阅读 | 是 |
| 阅读结束或手动停止 | 是，短暂延迟后更新 |
| 点击“近100日浏览”数字 | 是 |
| 自动阅读跳转、页面重载、扩展重新注入 | 否，保留缓存 |

Lv0/Lv1 账户条件使用论坛累计统计；Lv2+ 使用 Connect 条件。只有页面明确标注近100日范围时，账号面板才将其标为近100日。

### Connect 后台标签

需要新数据时，扩展优先复用阅读窗口已有的 [Connect 账户页](https://connect.linux.do/)；没有则后台新建，不主动切换标签。读取成功后，仅自动关闭本次新建且仍处于后台的 Connect 标签。

已有标签、用户主动切入的标签或导航到其他网站的标签不会被关闭。登录、验证或读取失败时保留页面，方便处理。已有有效缓存时直接展示，自动阅读跳转不重新打开账户页。

## 常见问题

- **403、未登录或需要验证：** 切到保留的 Connect 标签，完成登录或验证，确认与论坛是同一账号，再返回助手点击刷新。扩展不会绕过验证。
- **429：** 等级接口已限流，请等冷却结束后重试，避免连续刷新。
- **昨日变化未显示：** 需要昨日已成功保存的可比记录；未获取的数据不会作为零处理。
- **界面没有更新：** 先重新加载扩展，再刷新论坛；已有 Connect 标签也需要刷新。
- **字段未获取：** 网站结构可能变化；请核对账户页并手动刷新，不要把旧缓存当作实时结果。

## 权限与目录

- `storage` 用于节点列表等状态。Chromium 默认站点权限为 `linux.do`、`idcflare.com` 和 `connect.linux.do`。Firefox 逐请求分流需要额外覆盖 `*.linux.do` 和 `*.ldstatic.com` 的 HTTPS 权限。
- [代理权限](https://developer.chrome.com/docs/extensions/reference/api/proxy) `proxy` 在安装时声明，仅在确认后写入规则。[可选站点授权](https://developer.chrome.com/docs/extensions/reference/api/permissions) 范围为 HTTPS，获取订阅时只向浏览器请求当前域名，完成后释放本次新增的授权。
- YAML 解析器为 npm 包 `js-yaml@4.3.3` 的浏览器发行版，移除了源映射引用。[MIT 许可](lib/js-yaml.LICENSE)。

```text
options/nodes.html            节点切换与本地代理入口
options/subscription.js       获取订阅、解析与筛选元数据
options/sites.js              站点域名与静态资源范围
options/routing.js            Chromium 域名分流与原代理规则保留
options/gecko.js              Firefox 逐请求分流
background/proxy-migration.js 清理旧版规则
background/service-worker.js  后台请求与临时标签管理
content/page-hook.js          页面请求观测
content/read-guard.js         阅读校验与冷却
content/assistant.js          界面、自动阅读与点赞逻辑
content/account-parser.js     共享账户字段解析
content/connect-reader.js     Connect 页面读取
content/bridge.js             用户脚本兼容层及页面操作
lib/html2canvas.min.js        本地截图依赖
linux.do.png                 扩展图标
manifest.json                扩展配置
```

## 开发与验证

`origin` 指向本分支仓库，`upstream` 指向 [上游项目](https://github.com/huades/aotulinuxdo)。从项目根目录使用 Node.js 22 运行离线测试。无需安装依赖，也不会访问实际订阅或论坛。

```sh
node tests/test-read-guard.js .
node --test tests/test-nodes.js
```

使用 `python3 scripts/package.py` 在 `dist/` 生成 Chromium 和 Firefox 的独立 ZIP 包。两个包均不包含原生组件。

## 2.6.7 更新：阅读接口限流识别

- 新增 `content/page-hook.js`（MAIN world，document_start）：观测 Discourse 前端发出的 `POST /topics/timings` 真实响应。旧版拦截器运行在隔离世界，看不到页面请求；Discourse 遇到 429 会静默排队重试，页面无任何异常，所以脚本会一直“空转”。
- 新增 `content/read-guard.js`：
  - `/topics/timings` 返回 429 → 按 `Retry-After` / `wait_seconds` 暂停，倒计时结束自动恢复；冷却后短时间再次被限流则指数退避，连续 5 次后停止自动恢复。
  - 全局限流（`Discourse-Rate-Limit-Error-Code` 为 `ip_*` / `id_*`）同样暂停；点赞等业务限流不影响阅读。
  - Cloudflare 挑战（`403` + `cf-mitigated: challenge`）→ 停止，需用户在页面完成验证后手动开始，扩展不会绕过验证。
  - 离开帖子前冲刷 Discourse 阅读队列（整页跳转会丢弃未发送的记录），并读取 `/t/{id}.json` 的 `last_read_post_number` 校验服务端是否真正计入；连续未计入判定为静默限流。
  - 连续 3 帖没有任何成功上报（常见原因：窗口未聚焦，Discourse 不累计时间）→ 暂停并提示。
  - 未被计入的帖子不再记为本地已读。
- 测试：`node tests/test-read-guard.js .`

## 2.6.6 更新

统一实时与缓存账号展示、修正等级判断、改善字段解析；增加紧凑表情界面与昨日对比；后台 Connect 临时标签读取成功后自动关闭。

修复自动点赞的首帖 ID 识别：支持首帖内部属性及反应计数器，区分楼层号与真实帖子 ID；等待字段就绪，且不以任意回复替代首帖，点击前再次确认页面与首帖。

首帖优先使用已核对的 `article#post_1[data-post-id]` 结构。已对用户提供的真实 HTML 完成离线解析回归测试；尚未完成浏览器内实际点赞验证。页面回应总数可能包含多个表情，不等同于单独的爱心数量。

账户解析思路参考 [LDStatusPro](https://github.com/caigg188/LDStatusPro)，在本扩展中独立实现。主脚本保留原项目的 MIT License 声明；`html2canvas` 遵循自身许可证。

自动化访问可能受网站规则、限流或页面变化影响。请合理设置速度与数量，并遵守网站服务条款及社区规则。

## English

Local Chrome extension for automatic Linux.do reading, optional likes and account statistics. Load the folder containing `manifest.json` through `chrome://extensions/` → **Developer mode** → **Load unpacked**. No build step is required. See the corresponding [English guide](README_EN.md) for configuration, refresh rules and troubleshooting.
