'use strict';

browser.proxy.onRequest.addListener(SiteProxy.handle, { urls: ['https://linux.do/*'] });
