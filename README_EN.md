# aotulinuxdo

English · [简体中文](README.md)

A local Google Chrome reading helper for [Linux.do](https://linux.do/), migrated from an enhanced userscript. Uses Manifest V3; no userscript manager or build step is required.

Based on [huades/aotulinuxdo](https://github.com/huades/aotulinuxdo) 2.6.6.

## Features

- Reading pauses on HTTP 429 and respects the longer of the server’s wait hints. A challenge or five consecutive cooldowns require a manual restart. The reading panel shows the reason, countdown and expected end time. You can schedule or cancel automatic resumption in the same tab.
- Click the extension icon to open Linux.do in a new tab.
- Automatic reading, smooth scrolling, pauses, elapsed-time display and reading history.
- Optional automatic likes with mode and minimum-like-count controls.
- Pointer/Mouse events for page controls; no `chrome.debugger` permission or hardware-trusted mouse simulation.
- Connect account conditions for Lv2+, with actual and target levels kept separate.
- Compact emoji account panel with thin progress bars, update times and daily changes. Comparisons require a saved previous-day record with matching levels and statistical scope.
- Failed refreshes retain the same account's last successful data. Caches are account-scoped; HTTP 429 starts a cooldown for level requests.

## Requirements and Installation

Use Chrome 111+ or a recent Chromium-based Edge. Account features require signing in to Linux.do.

1. Click **Code → Download ZIP** in this repository and extract it to a permanent folder.
2. Open `chrome://extensions/` in Chrome.
3. Enable **Developer mode** and click **Load unpacked**.
4. Select the folder containing `manifest.json`, not its parent or the ZIP file.
5. Open and refresh [Linux.do](https://linux.do/). The helper panel indicates successful loading.

After replacing local source files, click **Reload** on the extensions page, then refresh the forum. No Node.js, API key or manual configuration-file edits are required.

## Configuration and Use

1. Adjust reading speed, scope and limits in **Settings**.
2. Set the like mode and minimum like count in **Reading**. The minimum defaults to `5`; enable automatic likes only if desired.
3. Click **Start reading** to see status and elapsed time. Stop ends the current reading session.
4. View conditions and timestamps in **Account**; use **Refresh** for a manual update.
5. The icon-only GitHub link in the panel header opens this repository.

### Recent-100-Day Counter

The counter reads the current value in the account's posts-read row: `18142/20000` supplies `18142`, not the requirement on the right.

| Event | Updates the counter |
| --- | --- |
| Start reading | Yes |
| Finish or manually stop | Yes, after a short delay |
| Click the counter | Yes |
| Automatic navigation, page reload or extension reinjection during reading | No; retains the cached counter |

Lv0/Lv1 conditions use cumulative forum statistics; Lv2+ uses Connect conditions. The account panel labels a period as recent 100 days only when the source page explicitly specifies it.

### Background Connect Tab

When new data is required, the extension reuses a [Connect account page](https://connect.linux.do/) in the reading window or creates an inactive tab there. It does not deliberately switch tabs. After a successful read, it closes only the tab created for that request if it is still inactive and on Connect.

Existing tabs, tabs activated by the user, and tabs navigated elsewhere are preserved. Sign-in, verification and read failures leave the page available for troubleshooting. Valid cached data renders immediately; automatic reading navigation does not reopen Connect.

## Reading pauses in 2.7.5

During an eligible reading 429, the focused page checks its exit IP every 30 seconds via the same site's `/cdn-cgi/trace`. After a change, a subsequent successful reading report from that page ends the saved countdown for all tabs on the same site. Only tabs already waiting to resume will start reading. No test reports are sent. The IP baseline stays in page memory and resets on reload. Account or site-wide restrictions, additional limits and manual verification still apply.

After HTTP 429, confirm “跳过 429 冷却并重试” to dismiss the saved countdown and restart reading in the current tab. The server still decides whether to accept the request. A new 429 pauses reading again. The panel displays the time and status of a later successful reading report from this page. The helper still verifies read progress separately.

A local pause for failed requests, missing reports or stalled progress can be skipped after confirmation. During a local pause eligible for automatic resumption, the focused tab checks the same site's `/cdn-cgi/trace` every 30 seconds and clears the local pause if the exit IP changes. The address stays in memory for that page. Reloading establishes a new baseline. Failed checks leave the timer intact. Server rate limits, queue delays and verification requirements still apply.

## Site proxy in 2.7.2

Open **Extension options** from the browser’s extension manager even if the forum is unavailable. The helper also links to this page from the **节点** tab or the collapsible section. Disable older copies of the extension before loading this fork.

1. Enter the final HTTPS subscription URL and authorize its host. The importer accepts Clash YAML, JSON, newline-separated links and Base64 link lists, up to 2 MiB and 2,000 distinct nodes. It omits cookies and rejects redirects.
2. Select an unauthenticated HTTP, HTTPS, SOCKS4 or SOCKS5 proxy and confirm. VLESS, Trojan, SS and VMess appear in the list as incompatible with direct browser connections. A local HTTP or SOCKS5 listener is optional. Node selection is manual and respects server wait times.
3. Reopen the forum. A saved rule does not guarantee that the selected endpoint is reachable. **恢复原设置** clears this extension’s rule. Clearing the list preserves the rule.

**Scope**. Regular windows route `linux.do`, `ldstatic.com` and all their subdomains through the selected endpoint, including Connect and the image CDN. Other hosts retain their previous routes. After upgrading from 2.7.0 or 2.7.1, select a node again. The extension removes its earlier rules on upgrade.

- Chrome and Edge preserve explicit direct connections or representable fixed proxies and domain exceptions. The extension declines to replace existing PAC scripts, automatic detection, unsupported bypass rules and settings controlled by other extensions or policy.
- In system mode, the browser does not expose the underlying rules. The helper defaults to leaving the configuration alone. Only confirm direct mode if all traffic already goes direct. Restore before switching networks or enabling a system proxy. This temporary selection is cleared at browser startup.
- The unsigned Firefox 140+ test package uses [proxy.onRequest](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/proxy/onRequest) for HTTPS requests to both domain families without replacing global proxy settings. Load its extracted manifest temporarily via `about:debugging#/runtime/this-firefox`. This build has not been tested in a live Firefox browser.

The extension stores node summaries in session storage. Chromium retains the selected proxy endpoint and original routing details in its PAC rule. Firefox saves the selected endpoint in local extension storage. Subscription URLs, raw responses and authentication fields are discarded.

Run `python3 scripts/package.py` to generate separate Chromium and Firefox ZIP files in `dist/`.

Run `node tests/test-read-guard.js .` and `node --test tests/test-nodes.js` with Node.js 22 for offline regression tests.

## Troubleshooting

- **403, sign-in or verification required:** Open the preserved Connect tab, finish sign-in or verification with the same account as the forum, then refresh the helper's account panel. Verification is not bypassed.
- **429:** Wait for the level-request cooldown; avoid repeated refreshes.
- **No daily change marker:** A comparable saved record from yesterday is required. Missing values are not treated as zero.
- **Old UI:** Reload the extension and refresh the forum. Refresh any existing Connect tab too.
- **Unavailable fields:** Website markup may have changed. Check the account page and refresh manually; cached values are not live results.

## Permissions and Structure

`storage` holds session data. Firefox also requests HTTPS access to the routed domains and their subdomains. Default Chromium host permissions cover `linux.do`, `idcflare.com` and `connect.linux.do`. The extension requests the subscription’s HTTPS host on demand and releases newly granted access after fetching. The required `proxy` permission enables manual routing after confirmation. The bundled browser build of `js-yaml@4.3.3` is distributed under its [MIT license](lib/js-yaml.LICENSE).

```text
background/service-worker.js  Background requests and temporary tab lifecycle
content/assistant.js          UI, reading and likes
content/account-parser.js     Shared account parser
content/connect-reader.js     Connect page reader
content/bridge.js             Userscript compatibility and page interactions
lib/html2canvas.min.js        Bundled screenshot dependency
linux.do.png                 Extension icon
manifest.json                Extension configuration
```

## Version 2.6.6

Unified live/cached account rendering, corrected level detection and improved parsing; compact emoji UI and daily comparisons; automatic cleanup of successfully read temporary background Connect tabs.

Fixed first-post ID detection for automatic likes: reads nested post attributes and reaction counters, distinguishes floor numbers from global post IDs, waits for readiness, never substitutes an arbitrary reply, and rechecks the page and first post before clicking.

First-post detection prioritizes verified `article#post_1[data-post-id]` markup. Offline parsing regression tests passed against user-supplied real HTML; live browser clicking remains unverified. Reaction totals can include multiple emoji types rather than heart reactions alone.

The shared parser independently implements ideas informed by [LDStatusPro](https://github.com/caigg188/LDStatusPro). The main script retains the original project's MIT License declaration; `html2canvas` follows its own license.

Automated access may be affected by website rules, rate limits and markup changes. Use reasonable speeds and limits, and follow the website's terms and community rules.
