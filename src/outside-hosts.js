'use strict';

// Which hosts outside this machine a command, a process or a URL would reach.
//
// Used by the /goal scope guard (src/goal.js, _goalScopeGate): a goal runs
// unattended, and with commands auto-approved nothing stopped it from acting on
// systems that are not yours. That is exactly how a goal told to "pick a random
// target" ran attacks on a live third-party site for hours. During a goal, a
// command or page that reaches an outside host now asks first, even with
// auto-approve on - unless that host is allowed (navy.goalAllowedHosts, or
// "Allow for this goal" on the card).
//
// Heuristic by nature: it reads the command text, so a script that opens its
// own connections (`node attack.js`) is not seen. It errs toward asking: a
// false alarm costs one click, a miss is the thing this exists to stop.
// Pure - tested in test/suite-review.js.

// This machine. Not the LAN: 192.168.x.x is someone's other machine.
const LOCAL_HOST = /^(?:localhost|localhost\.localdomain|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1?|\[::1?\]|host\.docker\.internal)$/i;

// Hosts normal development reaches - source and package registries - allowed
// by default so cloning a repo or installing a package mid-goal does not stop
// it. navy.goalAllowedHosts replaces this list.
const DEFAULT_ALLOWED_HOSTS = [
  'github.com', '*.github.com', '*.githubusercontent.com', 'gitlab.com', 'bitbucket.org',
  'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org',
  'crates.io', '*.crates.io', 'proxy.golang.org', 'sum.golang.org', 'rubygems.org',
  'repo.maven.apache.org', 'repo1.maven.org', 'nuget.org', '*.nuget.org', 'nodejs.org',
];

// Tools whose arguments name a host even without a URL scheme (`nmap example.com`).
const NETWORK_TOOL = /(?:^|[\s;&|(`'"])(?:curl|wget|httpie|http|nc|ncat|netcat|nmap|masscan|ping|ping6|traceroute|tracert|dig|nslookup|host|whois|telnet|ssh|scp|sftp|rsync|ftp|openssl|sqlmap|nikto|ffuf|gobuster|dirb|dirsearch|wfuzz|hydra|medusa|wpscan|nuclei|httpx|subfinder|amass|assetfinder|katana|gau|waybackurls|feroxbuster|arjun|dalfox|xsstrike|commix|zap|burp|metasploit|msfconsole|responder|crackmapexec|smbclient|enum4linux|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Test-NetConnection|Resolve-DnsName)(?=$|[\s;&|)`'"])/i;

// A name that ends like a file, not a domain - `app.js`, `index.html`.
const FILE_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|py|pyc|txt|md|html?|css|scss|less|log|sh|bash|zsh|bat|cmd|ps1|exe|dll|so|dylib|zip|gz|tgz|tar|7z|rar|png|jpe?g|gif|svg|webp|ico|xml|ya?ml|toml|ini|cfg|conf|lock|csv|tsv|pdf|rs|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|vue|svelte|map|wasm|bin|env|pem|key|crt|cer|db|sqlite|sql|out|tmp|bak|old|orig|patch|diff|spec|test|min|d|local)$/i;

function normHost(h) {
  return String(h || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

function isLocalHost(h) {
  return LOCAL_HOST.test(normHost(h));
}

function validIPv4(ip) {
  const parts = ip.split('.');
  return parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

// `pattern` is a host, or `*.domain` for that domain's subdomains (and the
// domain itself).
function hostMatches(host, pattern) {
  const h = normHost(host);
  const p = normHost(pattern);
  if (!h || !p) return false;
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return h === base || h.endsWith('.' + base);
  }
  return h === p;
}

function hostAllowed(host, allowed = []) {
  return allowed.some(p => hostMatches(host, p));
}

// The outside hosts named in `text`, lowercased, in first-seen order.
function outsideHosts(text) {
  const s = String(text || '');
  const found = [];
  const add = (h) => {
    const n = normHost(h);
    if (!n || isLocalHost(n) || found.includes(n)) return;
    found.push(n);
  };
  // Anything with a scheme: http(s)://, ws://, ssh://, ftp://, a database URL...
  const urlRe = /\b(?:https?|wss?|ftps?|sftp|ssh|git|smb|telnet|ldaps?|mysql|postgres(?:ql)?|redis|mongodb(?:\+srv)?|amqp|mqtt):\/\/(?:[^\s/@'"`]+@)?(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)/gi;
  for (const m of s.matchAll(urlRe)) add(m[1]);
  // An IPv4 address anywhere: a network tool, a script argument, a URL above.
  for (const m of s.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/g)) {
    if (validIPv4(m[1])) add(m[1]);
  }
  if (NETWORK_TOOL.test(s)) {
    // user@host, as ssh/scp/rsync take it.
    for (const m of s.matchAll(/\b[\w.-]+@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+)/gi)) add(m[1]);
    // A bare domain argument: two or more labels, ending in a letters-only TLD
    // that is not a file extension.
    for (const m of s.matchAll(/(?<![\w./@-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24})(?=$|[\s:/'"`;,)|&])/gi)) {
      if (!FILE_EXT.test(m[1])) add(m[1]);
    }
  }
  return found;
}

module.exports = { outsideHosts, isLocalHost, hostMatches, hostAllowed, DEFAULT_ALLOWED_HOSTS };
