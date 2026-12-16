'use strict';

// Drop our legacy rules on upgrade. 2.7.0 forced DIRECT and 2.7.1 omitted
// Connect. Do not silently broaden an existing proxy selection.
function releaseStaleProxy(startup) {
  chrome.proxy.settings.get({ incognito: false }, result => {
    if (chrome.runtime.lastError || result?.levelOfControl !== 'controlled_by_this_extension') return;
    const pac = result.value?.pacScript?.data;
    if (!pac) return;
    const legacy = pac.includes('host.slice(-9) === ".linux.do"') && pac.includes('return "DIRECT";');
    const mainOnly = pac.startsWith('// linuxdo-site-v1 ');
    const snapshot = startup && pac.startsWith('// linuxdo-site-v2 ') && pac.split('\n', 1)[0].includes('"confirmedDirect":true');
    if (legacy || mainOnly || snapshot) chrome.proxy.settings.clear({ scope: 'regular_only' });
  });
}

chrome.runtime.onInstalled.addListener(() => releaseStaleProxy(false));
chrome.runtime.onStartup.addListener(() => releaseStaleProxy(true));
