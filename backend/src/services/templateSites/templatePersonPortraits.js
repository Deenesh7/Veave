/**
 * DOM-aware association of people with their portraits.
 *
 * A page that lists people (leadership, team, faculty, staff, profiles) shows each person as a picture and a name that sit together in the
 * markup: in one figure, one card, or - on page builders such as Squarespace - a picture block followed by a caption block. This reads
 * those relationships from the HTML itself instead of guessing from a picture's file name or asking a model which picture is whose.
 *
 * Every association carries a confidence score and the evidence for it. Only an association at or above `minConfidence` is `assigned`; a
 * picture claimed by two people, a picture that shows several people, a person with two equally likely pictures, and a picture whose
 * owner cannot be told are reported (`ambiguous`, `shared`, `missing`) and never assigned: a wrong face on a name is worse than none.
 */
const { parseHTML } = require('linkedom');

const MIN_CONFIDENCE = 0.7;
const TITLE_WORDS = new Set(['dr', 'prof', 'professor', 'mr', 'mrs', 'ms', 'miss', 'shri', 'sri', 'smt', 'er', 'ar', 'rev', 'sir', 'madam', 'hon', 'the']);
const NOT_A_PORTRAIT = /(?:logo|icon|sprite|favicon|pixel|spacer|blank|placeholder|badge|banner|background|bg[-_])/i;
const MAX_CLIMB = 9;

const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/** The words of a name that identify the person (titles and single letters left out). */
function nameTokens(name) {
  return squash(name).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((word) => word.length > 1 && !TITLE_WORDS.has(word));
}

/** The people (of `people`) whose every identifying word is in `text`; a person whose words are all inside a more complete match is dropped. */
function peopleIn(text, people) {
  const words = new Set(nameTokens(text));
  const found = people.filter((person) => person.tokens.length && person.tokens.every((token) => words.has(token)));
  return found.filter((person) => !found.some((other) => other !== person && other.tokens.length > person.tokens.length && person.tokens.every((token) => other.tokens.includes(token))));
}

function pictureUrl(node, baseUrl) {
  const attr = (name) => squash(node.getAttribute(name));
  const fromSet = (value) => { const parts = squash(value).split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean); return parts[parts.length - 1] || ''; };
  const raw = attr('data-image') || attr('data-src') || attr('src') || fromSet(attr('data-srcset')) || fromSet(attr('srcset'));
  if (!raw || /^data:/i.test(raw)) return '';
  try { return new URL(raw, baseUrl || 'http://source.invalid/').href; } catch { return ''; }
}

function usablePicture(node, url) {
  if (!url) return false;
  if (/\.(?:svg|gif|ico)(?:[?#]|$)/i.test(url) || NOT_A_PORTRAIT.test(url) || NOT_A_PORTRAIT.test(squash(node.getAttribute('class')))) return false;
  const width = Number(node.getAttribute('width')); const height = Number(node.getAttribute('height'));
  return !((width && width < 60) || (height && height < 60));
}

/** Text nodes and pictures of an element, in document order. */
function walk(node, visit) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) visit({ text: child.nodeValue });
    else if (child.nodeType === 1) {
      const tag = String(child.tagName).toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
      if (tag === 'img') visit({ img: child });
      else walk(child, visit);
    }
  }
}

/** The text of an element with a space between its pieces (textContent glues "Deepak<br>Director" into "DeepakDirector"). */
function textOf(node) {
  const parts = [];
  walk(node, (item) => { if (item.text) parts.push(item.text); });
  return parts.join(' ');
}

/**
 * @param {string} html     the page's markup
 * @param {object} options  { baseUrl, people: [{ name, role? }], minConfidence }
 * @returns {{ associations: object[], unmatchedPictures: object[], summary: object }}
 */
function associatePortraits(html, { baseUrl = '', people = [], minConfidence = MIN_CONFIDENCE } = {}) {
  const { document } = parseHTML(String(html || ''));
  const list = people.map((person) => ({ name: squash(person.name), role: person.role || '', tokens: nameTokens(person.name) })).filter((person) => person.name);
  const pictures = [];
  document.querySelectorAll('img').forEach((node) => {
    const url = pictureUrl(node, baseUrl);
    if (usablePicture(node, url)) pictures.push({ node, url, alt: squash(node.getAttribute('alt')) });
  });
  const claims = new Map(); // person name -> [{ url, confidence, method, evidence, alt }]
  const sharedPictures = new Set();
  const addClaim = (person, picture, confidence, method, evidence) => {
    const own = claims.get(person.name) || [];
    own.push({ url: picture.url, alt: picture.alt, confidence, method, evidence });
    claims.set(person.name, own);
  };

  pictures.forEach((picture) => {
    // What the picture says about itself: its alt text and the figure it is in.
    const named = peopleIn(`${picture.alt} ${picture.node.getAttribute('title') || ''}`, list);
    if (named.length > 1) { sharedPictures.add(picture.url); return; }
    if (named.length === 1) addClaim(named[0], picture, 0.97, 'alt-text', [`alt text names ${named[0].name}`]);
    // The nearest ancestor that also holds a person's name.
    let box = picture.node.parentElement;
    for (let depth = 0; box && depth < MAX_CLIMB; depth += 1, box = box.parentElement) {
      const inside = peopleIn(textOf(box), list);
      if (!inside.length) continue;
      const here = [...box.querySelectorAll('img')].filter((node) => usablePicture(node, pictureUrl(node, baseUrl)));
      if (here.length === 1) {
        if (inside.length > 1) { sharedPictures.add(picture.url); break; }
        const caption = box.querySelector('figcaption') && peopleIn(textOf(box.querySelector('figcaption')), list).length === 1;
        const heading = [...box.querySelectorAll('h1,h2,h3,h4,h5,h6,strong,b')].some((node) => peopleIn(textOf(node), list).length === 1);
        addClaim(inside[0], picture, caption ? 0.95 : heading ? 0.9 : 0.85, caption ? 'figure-caption' : 'same-card', [caption ? `figcaption of the figure names ${inside[0].name}` : `the only picture in the block that names ${inside[0].name}`]);
      } else {
        // Several pictures share this block: they are paired by order below, never by guesswork here.
        picture.group = box;
      }
      break;
    }
  });

  // Blocks that hold several people and pictures (a row of cards whose captions are separate blocks): each person is paired with the one
  // picture between the previous name and theirs (picture, then name), or between theirs and the next name (name, then picture).
  const groups = [...new Set(pictures.map((picture) => picture.group).filter(Boolean))];
  groups.forEach((box) => {
    const events = [];
    const seen = new Set();
    walk(box, (item) => {
      if (item.img) {
        const found = pictures.find((picture) => picture.node === item.img);
        if (found) events.push({ picture: found });
      } else {
        peopleIn(item.text, list).forEach((person) => { if (!seen.has(person.name)) { seen.add(person.name); events.push({ person }); } });
      }
    });
    const people2 = events.filter((event) => event.person);
    if (!people2.length) return;
    const pair = (before) => {
      const out = [];
      for (let i = 0; i < events.length; i += 1) {
        if (!events[i].person) continue;
        let from = i - 1; let to = i; let step = -1;
        if (!before) { from = i + 1; to = events.length; step = 1; }
        const between = [];
        for (let k = from; k !== (before ? -1 : to) && k >= 0 && k < events.length; k += step) {
          if (events[k].person) break;
          if (events[k].picture) between.push(events[k].picture);
        }
        if (between.length !== 1) return null;
        out.push({ person: events[i].person, picture: between[0] });
      }
      return out;
    };
    const beforeName = pair(true);
    const afterName = pair(false);
    // Both readings fit only when pictures and names strictly alternate with one extra at an end: then the layout does not say which it is.
    const chosen = beforeName && afterName ? null : (beforeName || afterName);
    if (!chosen) return;
    if (new Set(chosen.map((item) => item.picture.url)).size !== chosen.length) return;
    chosen.forEach((item) => addClaim(item.person, item.picture, 0.78, 'sequence', [`one picture ${beforeName ? 'before' : 'after'} the name ${item.person.name} in a block of ${people2.length} people`]));
  });

  // Decide: one best picture per person, a picture is never given to two people, and a tie is not a decision.
  const associations = list.map((person) => {
    const own = (claims.get(person.name) || []).sort((a, b) => b.confidence - a.confidence);
    if (!own.length) return { person: person.name, role: person.role, status: 'missing', confidence: 0, imageUrl: null, evidence: ['no picture in the page is tied to this name'] };
    const best = own[0];
    const rivals = own.filter((claim) => claim.url !== best.url && best.confidence - claim.confidence < 0.1);
    if (rivals.length) return { person: person.name, role: person.role, status: 'ambiguous', confidence: best.confidence, imageUrl: null, candidates: [best, ...rivals].map((claim) => claim.url), evidence: [`${1 + rivals.length} pictures are about equally likely`] };
    return { person: person.name, role: person.role, status: best.confidence >= minConfidence ? 'assigned' : 'low-confidence', confidence: best.confidence, imageUrl: best.url, alt: best.alt, method: best.method, evidence: best.evidence };
  });
  const owners = new Map();
  associations.filter((item) => item.imageUrl).forEach((item) => owners.set(item.imageUrl, [...(owners.get(item.imageUrl) || []), item]));
  owners.forEach((items) => {
    if (items.length < 2) return;
    items.forEach((item) => { Object.assign(item, { status: 'ambiguous', evidence: [...item.evidence, `the same picture is also tied to ${items.filter((other) => other !== item).map((other) => other.person).join(', ')}`], imageUrl: null }); });
  });
  associations.forEach((item) => { if (item.imageUrl && sharedPictures.has(item.imageUrl)) Object.assign(item, { status: 'shared', imageUrl: null, evidence: [...item.evidence, 'the picture shows several people'] }); });

  const used = new Set(associations.map((item) => item.imageUrl).filter(Boolean));
  const unmatchedPictures = pictures.filter((picture) => !used.has(picture.url)).map((picture) => ({ url: picture.url, alt: picture.alt, shared: sharedPictures.has(picture.url) }));
  const count = (status) => associations.filter((item) => item.status === status).length;
  return { associations, unmatchedPictures, summary: { people: list.length, assigned: count('assigned'), ambiguous: count('ambiguous'), shared: count('shared'), lowConfidence: count('low-confidence'), missing: count('missing') } };
}

module.exports = { associatePortraits, nameTokens, peopleIn, MIN_CONFIDENCE };
