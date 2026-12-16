'use strict';

// The browser-specific proxy rules and the Firefox request filter share this list.
// Only compare complete DNS labels. Ignore a single trailing DNS root dot.
const LinuxDoSites = (() => {
  const domains = Object.freeze(['linux.do', 'ldstatic.com']);
  const patterns = Object.freeze(domains.map(domain => 'https://*.' + domain + '/*'));

  function matches(host) {
    const name = host.toLowerCase().replace(/\.$/, '');
    return domains.some(domain => name === domain || name.endsWith('.' + domain));
  }

  return Object.freeze({ domains, patterns, matches });
})();
