// Only in this run's Node processes: preserve TLS names and SNI, without
// relying on a public wildcard DNS answer for the disposable network.
const dns = require('node:dns');
const original = dns.lookup;
const domain = process.env.WATCH_DOMAIN;
if (!/^w[0-9a-f]{10}\.local\.snowglobe\.at$/.test(domain)) throw Error('Invalid globe');
dns.lookup = function (host, ...args) {
  return original(host === domain || host.endsWith(`.${domain}`) ? '127.0.0.1' : host, ...args);
};
