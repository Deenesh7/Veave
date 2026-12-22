/**
 * The website's shared identity after a page change: the brand and contact details in the site configuration (src/data/site.js, read by
 * the navigation and the footer) and the document metadata (index.html: title, description, Open Graph and Twitter tags).
 *
 * Put right here, deterministically (no model, only the site's own values and the researched evidence), and only when a page was
 * rewritten as a whole for another organisation (an ordinary page change never touches the shared files; a title that names someone
 * else, like the template's original owner, is then only told):
 *  1. The document metadata: title, description, Open Graph and Twitter tags follow the site's (new) name and description.
 *  2. A page rewritten for another organisation that replaces the one the website is named after: the shared brand, tagline and
 *     contact details still named the old organisation around the new page. Name fields take the target's name; any other value that
 *     names the old organisation or states an unsupported figure, year, phone or e-mail is replaced by the evidence fact of its kind
 *     (address, phone, e-mail, overview) or emptied. Nothing is invented: a value with no evidence behind it is removed, not guessed.
 *
 * What cannot be put right here (a component or another page that names the old organisation in its own code) is returned as notices.
 */
const SITE_FILE = /^src\/(?:data\/site|config\/site|siteConfig)\.(?:js|jsx|ts)$/;
const NAME_KEYS = new Set(['name', 'brand', 'brandName', 'siteName', 'organisation', 'organization', 'company', 'companyName', 'title', 'logoText']);
const TEXT_KEYS = new Set(['tagline', 'description', 'about', 'summary', 'intro', 'subtitle', 'slogan', 'mission', 'footerText', 'blurb']);
const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const digits = (value) => String(value).replace(/[^\d]/g, '');

/** The distinctive words of an organisation's name ("Meadowvale" of "Meadowvale Hospital"): the words that would betray it. */
function distinctive(name) {
  const generic = new Set(['hospital', 'college', 'university', 'school', 'institute', 'clinic', 'centre', 'center', 'medical', 'health', 'the', 'and', 'of', 'group', 'company', 'inc', 'ltd', 'studio', 'design']);
  return squash(name).split(' ').filter((word) => word.length >= 3 && !generic.has(word));
}
const namesAny = (text, names) => names.some((name) => { const words = distinctive(name); const own = squash(text); return words.length ? words.every((word) => new RegExp(`\\b${word}\\b`).test(own)) : own.includes(squash(name)); });

/** What is wrong with a value shown to visitors, against the evidence corpus: an old name, a figure, year, phone or e-mail nobody researched. */
function valueProblems(value, { oldNames = [], corpus = '' }) {
  const text = String(value || '');
  const problems = [];
  if (oldNames.length && namesAny(text, oldNames)) problems.push('names the previous organisation');
  const known = digits(corpus) ? String(corpus) : '';
  for (const year of text.match(/\b(?:1[89]|20)\d{2}\b/g) || []) if (!/©\s*$/.test(text.slice(0, text.indexOf(year))) && !known.includes(year)) problems.push(`year ${year} is not in the research`);
  for (const figure of text.match(/\b\d[\d,.]{1,}\b/g) || []) if (!/^(?:1[89]|20)\d{2}$/.test(figure) && !digits(known).includes(digits(figure))) problems.push(`figure ${figure} is not in the research`);
  for (const email of text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || []) if (!known.toLowerCase().includes(email.toLowerCase())) problems.push(`e-mail ${email} is not in the research`);
  return problems;
}

/** The evidence value that may stand in a shared field of this kind, or '' when the research has none. */
function evidenceFor(key, evidence) {
  const facts = evidence?.facts || [];
  // Contact facts by what they say, whatever category the extraction gave them ("Its admissions email is ..." came as "other").
  const contact = [...facts.filter((fact) => fact.category === 'contact'), ...facts.filter((fact) => fact.category !== 'contact' && (Object.keys(fact.fields || {}).some((key) => /mail|phone|tel|address/i.test(key)) || /\b(?:address|phone|telephone|e-?mail)\b/i.test(`${fact.title} ${fact.value}`)))];
  const field = (names, pattern) => {
    for (const fact of contact) for (const [name, value] of Object.entries(fact.fields || {})) if (names.test(name) && typeof value === 'string' && value.trim()) return value.trim();
    for (const fact of contact) { const match = `${fact.value || ''} ${fact.title || ''}`.match(pattern); if (match) return match[0].trim(); }
    return '';
  };
  if (/mail/i.test(key)) return field(/mail/i, /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/);
  if (/phone|tel/i.test(key)) return field(/phone|tel/i, /\+?\d[\d\s()-]{6,}\d/);
  if (/address|location|city/i.test(key)) return field(/address|location/i, /[^.]{8,120}\d{5,6}/) || (contact[0] ? String(contact[0].value || contact[0].title).slice(0, 140) : '');
  if (TEXT_KEYS.has(key)) {
    // A statement about the organisation, not a note about where it was read ("The college's website describes ...").
    const reported = /\b(?:website|homepage|home page|web ?page|page|section|brochure|prospectus|according to)(?:'s)?\b|\b(?:describes|states|says)\b/i;
    const overview = facts.find((fact) => fact.category === 'overview' && String(fact.value || fact.title).length >= 30 && !reported.test(String(fact.value || fact.title)));
    if (!overview) return '';
    const sentence = String(overview.value || overview.title).split(/(?<=[.!?])\s+/)[0].trim();
    return sentence.length <= 160 ? sentence : `${sentence.slice(0, 157).replace(/\s+\S*$/, '')}…`;
  }
  return '';
}

const escapeJs = (value, quote) => String(value).replace(/\\/g, '\\\\').replace(new RegExp(quote, 'g'), `\\${quote}`);
const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The top-level string values of the site configuration (`name: 'X'`), with where they are. */
function siteValues(source) {
  return [...String(source).matchAll(/^(\s*)([A-Za-z_$][\w$]*)\s*:\s*(['"`])((?:\\.|(?!\3)[^\\\n])*)\3/gm)].map((match) => ({ key: match[2], quote: match[3], value: match[4], index: match.index, text: match[0] }));
}

/**
 * @param p.files      the website's files after the page change
 * @param p.target     { name, oldNames, rewrite } of the change (null: only the metadata is checked against the site's own name)
 * @param p.evidence   the evidence of the change (facts with categories), JSON form
 * @param p.corpus     the researched text the values are checked against
 * @param p.fullPage   the change rewrote a whole page (an organisation replacement is applied only then)
 * @returns { changed: [{path, content}], previous: [{path, content}], changes: [string], notices: [string] }
 */
function syncSharedIdentity({ files, target = null, evidence = null, corpus = '', fullPage = false, pagePath = '' }) {
  const out = { changed: [], previous: [], changes: [], notices: [] };
  const siteFile = files.find((file) => SITE_FILE.test(file.path));
  const values = siteFile ? siteValues(siteFile.content) : [];
  const nameEntry = values.find((item) => NAME_KEYS.has(item.key));
  const siteName = nameEntry?.value || '';
  // The organisation is replaced when the page was rewritten as a whole for a target that is not what the website is named after.
  // (also when the page writer already renamed the site in this same change: the document tags still have to follow)
  const replacing = Boolean(target?.rewrite && fullPage && target.name && siteName);
  // The names being replaced: the site's own name, unless it already is the target's (then only the names the page replaced).
  const oldNames = replacing ? [...new Set([siteName, ...(target.oldNames || [])].filter((value) => value && !namesAny(value, [target.name]) && !namesAny(target.name, [value])))] : [];
  let name = siteName;
  let description = (values.find((item) => TEXT_KEYS.has(item.key)) || {}).value || '';

  if (siteFile && replacing) {
    let content = siteFile.content;
    // From the end, so the positions of the earlier values stay right.
    for (const item of [...values].sort((a, b) => b.index - a.index)) {
      let next = null;
      if (NAME_KEYS.has(item.key) && (item === nameEntry || namesAny(item.value, oldNames))) next = target.name;
      else {
        const problems = valueProblems(item.value, { oldNames, corpus });
        if (!problems.length) continue;
        next = evidenceFor(item.key, evidence);
        if (next && valueProblems(next, { oldNames, corpus }).length) next = '';
        out.changes.push(`site configuration "${item.key}": "${item.value.slice(0, 60)}" ${problems[0]}; ${next ? `now "${next.slice(0, 60)}" (from the research)` : 'removed (the research has no value for it)'}`);
      }
      if (next === null || next === item.value) continue;
      if (NAME_KEYS.has(item.key) && next === target.name) out.changes.push(`site configuration "${item.key}": "${item.value}" is now "${next}"`);
      const replaced = item.text.replace(`${item.quote}${item.value}${item.quote}`, `${item.quote}${escapeJs(next, item.quote)}${item.quote}`);
      content = content.slice(0, item.index) + replaced + content.slice(item.index + item.text.length);
      if (item === nameEntry) name = next;
      if (TEXT_KEYS.has(item.key)) description = next;
    }
    if (content !== siteFile.content) { out.previous.push({ path: siteFile.path, content: siteFile.content }); out.changed.push({ path: siteFile.path, content }); }
  }

  // The document metadata follows the site's name and description (whatever named someone else is replaced; nothing new is invented).
  const html = files.find((file) => file.path === 'index.html');
  // An ordinary page change never touches the shared files (only the page changes): a title that names someone else is told, not changed.
  if (html && name && !replacing) {
    const title = (html.content.match(/<title>([^<]*)<\/title>/i) || [])[1];
    if (title && !namesAny(title, [name])) out.notices.push(`The browser title of the website is "${title}", not "${name}" (index.html). Rebuild the website's identity, or edit the title, to change it.`);
    return out;
  }
  if (html && name) {
    let content = html.content;
    const desc = description && !valueProblems(description, { oldNames, corpus: corpus || description }).length ? description : '';
    const setTag = (pattern, make, label) => {
      const match = content.match(pattern);
      if (!match) return;
      const current = match[2];
      const wanted = make(current);
      if (wanted === null || wanted === current) return;
      content = content.replace(match[0], match[0].replace(`${match[1]}${current}${match[3]}`, `${match[1]}${wanted}${match[3]}`));
      out.changes.push(`index.html ${label}: "${current.slice(0, 60)}" is now "${wanted.slice(0, 60)}"`);
    };
    const namesSite = (value) => namesAny(value, [name]);
    const stale = (value) => !namesSite(value) || (oldNames.length && namesAny(value, oldNames));
    setTag(/(<title>)([^<]*)(<\/title>)/i, (current) => (stale(current) ? escapeHtml(name) : null), 'title');
    for (const [attr, label] of [['og:title', 'og:title'], ['og:site_name', 'og:site_name'], ['twitter:title', 'twitter:title']]) {
      setTag(new RegExp(`(<meta[^>]*(?:property|name)=["']${attr}["'][^>]*content=["'])([^"']*)(["'])`, 'i'), (current) => (stale(current) ? escapeHtml(name) : null), label);
    }
    for (const attr of ['description', 'og:description', 'twitter:description']) {
      setTag(new RegExp(`(<meta[^>]*(?:property|name)=["']${attr}["'][^>]*content=["'])([^"']*)(["'])`, 'i'), (current) => {
        const wrong = (oldNames.length && namesAny(current, oldNames)) || (!namesSite(current) && /\b(?:of|by|for)\s+\p{Lu}/u.test(current)) || valueProblems(current, { oldNames, corpus: corpus || current }).length;
        return wrong ? escapeHtml(desc || name) : null;
      }, attr);
    }
    if (content !== html.content) { out.previous.push({ path: html.path, content: html.content }); out.changed.push({ path: html.path, content }); }
  }

  // What still names the old organisation and is not a value this step may set: the shared components' own text, the other pages.
  if (oldNames.length) {
    const changedPaths = new Set(out.changed.map((file) => file.path));
    const shared = files.filter((file) => /^src\/components\/.+\.(?:jsx|tsx|js)$/.test(file.path) && !changedPaths.has(file.path) && namesAny(file.content.replace(/\{[^}]*\}/g, ' '), oldNames)).map((file) => file.path);
    if (shared.length) out.notices.push(`Shared parts of the website still name ${oldNames[0]} in their own code: ${shared.join(', ')}.`);
    const pages = files.filter((file) => /^src\/pages\/.+\.(?:jsx|tsx)$/.test(file.path) && file.path !== pagePath && namesAny(file.content, oldNames)).map((file) => file.path.replace(/^src\/pages\//, '').replace(/\.\w+$/, ''));
    if (pages.length) out.notices.push(`The website's name, tagline and page title now name ${target.name}. These pages still have ${oldNames[0]}'s content: ${pages.join(', ')}. Regenerate them for ${target.name} to finish the change.`);
  }
  return out;
}

module.exports = { syncSharedIdentity, valueProblems, evidenceFor, siteValues, namesAny };
