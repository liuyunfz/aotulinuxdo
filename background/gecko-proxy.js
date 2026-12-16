'use strict';

browser.proxy.onRequest.addListener(SiteProxy.handle, { urls: LinuxDoSites.patterns });
