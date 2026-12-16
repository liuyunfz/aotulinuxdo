'use strict';

// 2.7.0 used a catch-all DIRECT rule. Release only that extension-owned rule
// on upgrade. Also drop any user-confirmed direct snapshot at browser startup.
function releaseStaleProxy(startup) {
  chrome.proxy.settings.get({ incognito: false }, result => {
    if (chrome.runtime.lastError || result?.levelOfControl !== 'controlled_by_this_extension') return;
    const pac = result.value?.pacScript?.data;
    if (!pac) return;
    const legacy = pac.includes('host.slice(-9) === ".linux.do"') && pac.includes('return "DIRECT";');
    const snapshot = startup && pac.startsWith('// linuxdo-site-v1 ') && pac.split('\n', 1)[0].includes('"confirmedDirect":true');
    if (legacy || snapshot) chrome.proxy.settings.clear({ scope: 'regular_only' });
  });
}

chrome.runtime.onInstalled.addListener(() => releaseStaleProxy(false));
chrome.runtime.onStartup.addListener(() => releaseStaleProxy(true));
