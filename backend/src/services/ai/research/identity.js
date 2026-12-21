/**
 * The identity of the organisation a research is FOR, and the checks that keep everything else out of it.
 *
 * A name word is not enough: "Saveetha Medical College" and "Saveetha Engineering College" share "Saveetha" and are different
 * institutions; a page or a fact about one must never be used for the other. An institution is known by its distinctive words (the name
 * without generic words like college / institute) AND its KIND (medical, dental, engineering, law ...). Two names whose kinds are both
 * known and do not overlap are different institutions. A parent university whose name covers several kinds ("Saveetha Institute of
 * Medical and Technical Sciences") overlaps with each of them and is not refused.
 *
 *   targetOf(name, { officialUrl })   the target: { name, words, kinds, officialUrl, officialHost }
 *   kindsOf(text)                     the kinds a name states
 *   sameInstitution(found, target)    is `found` the target (distinctive word shared, kinds compatible)?
 *   otherInstitutionIn(text, target)  the name of ANOTHER institution of the same family stated in a text ("Saveetha Engineering College"), or ''
 *   hostConflicts(host, target)       a host of the family that belongs to another kind (saveethaengineering.com), or false
 *   confirmIdentity({ pages, target })  was the target's own site really read? { confirmed, officialPages, reasons }
 */

// Kinds of institution, each with the words that state it. A name may state several (a parent university).
const KINDS = {
  medical: ['medical', 'medicine', 'mbbs', 'physicians', 'surgeons'],
  dental: ['dental', 'dentistry'],
  engineering: ['engineering', 'technology', 'technical', 'polytechnic'],
  nursing: ['nursing'],
  pharmacy: ['pharmacy', 'pharmaceutical', 'pharmaceutics'],
  law: ['law', 'legal'],
  management: ['management', 'business'],
  architecture: ['architecture', 'planning'],
  physiotherapy: ['physiotherapy'],
  agriculture: ['agriculture', 'agricultural'],
  veterinary: ['veterinary'],
  arts: ['arts', 'humanities'],
  hospitality: ['hospitality', 'catering']
};
const KIND_OF_WORD = new Map(Object.entries(KINDS).flatMap(([kind, words]) => words.map((word) => [word, kind])));
// Words that say what an organisation is, not which one: never distinctive.
const GENERIC = new Set(['the', 'and', 'for', 'of', 'with', 'college', 'colleges', 'university', 'institute', 'institution', 'school', 'academy', 'hospital', 'hospitals', 'centre', 'center', 'foundation',
  'trust', 'society', 'group', 'sciences', 'science', 'studies', 'research', 'deemed', 'campus', 'official', 'website', 'india', 'limited', 'private', 'national', 'international', 'government', 'general',
  'city', 'state', 'medical', ...KIND_OF_WORD.keys()]);
const INSTITUTION = '(?:College|Institute|University|School|Hospital|Academy|Centre|Center|Faculty)';

const wordsOf = (value) => (String(value || '').toLowerCase().match(/[a-z]{3,}/g) || []);
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

/** The kinds a name or a host states ("Saveetha Medical College" -> medical; "saveethaengineering.com" -> engineering). */
function kindsOf(text) {
  const lower = String(text || '').toLowerCase();
  const kinds = new Set(wordsOf(lower).map((word) => KIND_OF_WORD.get(word)).filter(Boolean));
  // A host joins its words ("saveethaengineering"): the kind words are looked for inside it too.
  if (/^[a-z0-9.-]+$/.test(lower) && lower.includes('.')) for (const [word, kind] of KIND_OF_WORD) if (word.length >= 5 && lower.includes(word)) kinds.add(kind);
  return kinds;
}

/** The distinctive words of a name (not generic, not kinds): "Saveetha Medical College" -> ["saveetha"]. */
const distinctiveWords = (name) => [...new Set(wordsOf(name).filter((word) => word.length >= 4 && !GENERIC.has(word)))];

function targetOf(name, { officialUrl = '' } = {}) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  const url = /^https?:\/\//i.test(String(officialUrl || '')) ? String(officialUrl).trim() : '';
  return { name: clean, words: distinctiveWords(clean), kinds: kindsOf(clean), officialUrl: url, officialHost: hostOf(url) };
}

const kindsConflict = (a, b) => a.size > 0 && b.size > 0 && ![...a].some((kind) => b.has(kind));

/** Is `found` (a name) the target institution? A distinctive word in common and kinds that do not exclude each other. */
function sameInstitution(found, target) {
  const t = typeof target === 'string' ? targetOf(target) : target;
  if (!t?.words?.length) return true; // nothing distinctive to compare (a generic subject): not refused here
  const words = distinctiveWords(found);
  if (!words.some((word) => t.words.some((other) => other === word || (Math.min(word.length, other.length) >= 6 && word.slice(0, 5) === other.slice(0, 5))))) return false;
  return !kindsConflict(kindsOf(found), t.kinds);
}

/**
 * Another institution of the target's family named in a text: "<distinctive word> ... <kind words> College/Institute/..." whose kinds
 * exclude the target's. Returns its name, or ''.
 */
function otherInstitutionIn(text, target) {
  const t = typeof target === 'string' ? targetOf(target) : target;
  if (!t?.words?.length || !t.kinds.size) return '';
  for (const word of t.words) {
    const pattern = new RegExp(`\\b${word}(?:\\s+(?:[A-Z][A-Za-z&]*|of|and|&)){0,5}?\\s+${INSTITUTION}\\b(?:\\s+of(?:\\s+(?:[A-Z][A-Za-z&]*|and|&)){1,5})?`, 'gi');
    for (const match of String(text || '').matchAll(pattern)) {
      if (kindsConflict(kindsOf(match[0]), t.kinds)) return match[0].replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}

/** A host of the target's family that states another kind (saveethaengineering.com for Saveetha Medical College). */
function hostConflicts(host, target) {
  const t = typeof target === 'string' ? targetOf(target) : target;
  const h = String(host || '').toLowerCase();
  if (!h || !t?.words?.length || !t.kinds.size) return false;
  if (t.officialHost && (h === t.officialHost || h.endsWith(`.${t.officialHost}`))) return false;
  if (!t.words.some((word) => h.includes(word))) return false;
  return kindsConflict(kindsOf(h), t.kinds);
}

/**
 * Was the target's own website really read? Confirmed when a page of the given official host was read, or a page of a site named after
 * the target whose title or text names it (and names no other institution of its family instead).
 * @param pages the pages read ({ url, finalUrl, title, text })
 */
function confirmIdentity({ pages = [], target }) {
  const t = typeof target === 'string' ? targetOf(target) : target;
  const reasons = [];
  if (!t?.name) return { confirmed: false, officialPages: 0, reasons: ['no target organisation was named'] };
  const own = [];
  for (const page of pages) {
    const host = hostOf(page.finalUrl || page.url);
    if (!host || hostConflicts(host, t)) continue;
    const onOfficial = t.officialHost && (host === t.officialHost || host.endsWith(`.${t.officialHost}`));
    const named = t.words.length && t.words.every((word) => host.includes(word) || `${page.title || ''}`.toLowerCase().includes(word));
    if (!onOfficial && !named) continue;
    const head = `${page.title || ''} ${String(page.text || '').slice(0, 3000)}`;
    const other = otherInstitutionIn(page.title || '', t);
    if (other && !sameInstitution(page.title || '', t)) continue;
    if (onOfficial || t.words.every((word) => head.toLowerCase().includes(word))) own.push(page.finalUrl || page.url);
  }
  if (!own.length) reasons.push(t.officialHost ? `no page of ${t.officialHost} could be read` : `no page of a site named after ${t.name} was read`);
  return { confirmed: own.length > 0, officialPages: own.length, pages: own.slice(0, 10), reasons };
}

module.exports = { targetOf, kindsOf, distinctiveWords, sameInstitution, otherInstitutionIn, hostConflicts, confirmIdentity, KINDS };
