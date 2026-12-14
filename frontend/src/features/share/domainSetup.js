// Pure helpers for the "connect your own domain" setup: what the owner is shown for Root Domain and for Subdomain, built from the
// server's own classification (domainValidation.classifyHostname, returned by /hosting/domain/check) and the real DNS targets
// (/hosting/config -> dns). Nothing here invents an address: a target the server does not report is reported as missing.

export const DOMAIN_TYPES = [
  { id: 'root', label: 'Root Domain' },
  { id: 'subdomain', label: 'Subdomain' }
];

export const TYPE_TEXT = {
  root: { description: 'For domains like example.com', inputLabel: 'Enter your domain', placeholder: 'example.com', example: 'example.com' },
  subdomain: { description: 'For domains like blog.example.com or www.example.com', inputLabel: 'Enter your subdomain', placeholder: 'blog.example.com', example: 'blog.example.com' }
};

/** What the owner typed, reduced to a bare host name (no scheme, path, port or surrounding spaces). Never changes the box itself. */
export function cleanHost(input) {
  return String(input || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
}

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'or', 'ne', 'go']);

/** A quick local guess used while the server's answer is on its way; the server's classification always replaces it. */
export function guessSplit(host) {
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return { kind: 'apex', label: '@', apex: host };
  const tld = labels.at(-1);
  const take = tld.length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 3 : 2;
  const apex = labels.slice(-take).join('.');
  const sub = labels.slice(0, -take).join('.');
  if (!sub) return { kind: 'apex', label: '@', apex };
  if (sub === 'www') return { kind: 'apex', label: '@', apex, typedWww: true };
  return { kind: 'subdomain', label: sub, apex };
}

/** The classification to show: the server's answer when it is for this very host, else the local guess. */
export function classify(input, info) {
  const host = cleanHost(input);
  if (!host) return null;
  const guessed = guessSplit(host);
  if (info && info.kind && (cleanHost(info.hostname) === host || (info.typedWww && `www.${info.hostname}` === host))) {
    return { host, kind: info.kind, label: info.label || (info.kind === 'apex' ? '@' : guessed.label), apex: info.apex, typedWww: Boolean(info.typedWww), fromServer: true };
  }
  return { host, ...guessed, fromServer: false };
}

/** The type of domain the server says this is: 'root' or 'subdomain'. */
export const typeOfKind = (kind) => (kind === 'subdomain' ? 'subdomain' : 'root');

/**
 * Says what is wrong when the selected type and the typed name disagree (nothing is changed for the owner; they choose).
 * Returns null when they agree or nothing is typed.
 */
export function typeMismatch(type, input, info) {
  const found = classify(input, info);
  if (!found) return null;
  const actual = typeOfKind(found.kind);
  if (actual === type) return null;
  if (type === 'root') return { switchTo: 'subdomain', message: `${found.host} is a subdomain of ${found.apex}. Switch to Subdomain, or enter ${found.apex} to connect the root domain.` };
  return { switchTo: 'root', message: found.typedWww
    ? `${found.apex} with www is connected as a root domain (the root and www together). Switch to Root Domain.`
    : `${found.host} is a root domain. Switch to Root Domain, or enter a subdomain such as blog.${found.host}.` };
}

/**
 * The DNS records the owner has to add, from the real targets. `targets` = { ipv4, ipv6, cnameTarget } from the server config.
 * The root domain is an A record to the server. A subdomain is a CNAME to the ingress host: the operator's neutral target (`cnameTarget`) or,
 * without one, this site's own Veave address (`ingressHost`, like blog -> my-site.veave.net). Only when neither exists does a subdomain fall back to
 * the A record to the server (that is what the backend asks for in that case too). A missing target is returned as { missing: true } so the
 * screen can say so instead of showing a made-up value.
 */
export function buildRecords({ type, input, info = null, targets = {}, includeWww = false }) {
  const records = routingRecords({ type, input, info, targets, includeWww });
  // The ownership record comes from the server and only for the name it was issued for.
  const found = classify(input, info);
  if (info?.ownershipRecord && found && cleanHost(info.hostname) === (found.typedWww ? found.apex : found.host)) records.push(info.ownershipRecord);
  return records;
}

function routingRecords({ type, input, info, targets, includeWww }) {
  const found = classify(input, info);
  const records = [];
  if (type === 'subdomain') {
    const name = found && found.kind === 'subdomain' ? found.label : 'blog';
    const cname = targets.cnameTarget || targets.ingressHost || null;
    if (cname) records.push({ type: 'CNAME', name, value: cname });
    else records.push({ type: 'A', name, value: targets.ipv4 || null, missing: !targets.ipv4 });
    return records;
  }
  records.push({ type: 'A', name: '@', value: targets.ipv4 || null, missing: !targets.ipv4 });
  if (targets.ipv6) records.push({ type: 'AAAA', name: '@', value: targets.ipv6 });
  if (includeWww) records.push({ type: 'A', name: 'www', value: targets.ipv4 || null, missing: !targets.ipv4 });
  return records;
}

/** The text under the selector: the right example for the chosen type, with the owner's real name in it once one is typed. */
export function describeSetup(type, input, info) {
  const text = TYPE_TEXT[type];
  const found = classify(input, info);
  const detail = found && !typeMismatch(type, input, info)
    ? (found.kind === 'subdomain' ? `Subdomain: ${found.label} · Root domain: ${found.apex}` : `Root domain: ${found.apex}${found.typedWww ? ' (with www)' : ''}`)
    : null;
  return { ...text, detail };
}
