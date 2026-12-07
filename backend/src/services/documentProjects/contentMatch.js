/**
 * Is a piece of the document's content on a page? Shared by the section writer (to ask for a rewrite when something is missing) and by the
 * final check of the finished website. An item counts as present when most of its words and all of its numbers are in the page's text.
 */
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'has', 'have', 'its', 'our', 'their', 'your', 'will', 'can', 'all', 'any', 'not', 'but', 'into', 'than', 'also']);
const tokens = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter((word) => word.length > 2 && !STOP.has(word));
const numbersOf = (text) => [...new Set((String(text || '').match(/\d[\d,.]*\d|\d/g) || []).map((value) => value.replace(/,/g, '')))];

function bagOf(text) { return { words: new Set(tokens(text)), numbers: new Set(numbersOf(text)) }; }

/** { present, found } for one item against a bag made by bagOf(). Items with fewer than three words are not judged (always present). */
function check(itemText, bag) {
  const words = [...new Set(tokens(itemText))];
  if (words.length < 3) return { judged: false, present: true, found: 1 };
  const found = words.filter((word) => bag.words.has(word)).length / words.length;
  const numbersOk = numbersOf(itemText).every((value) => bag.numbers.has(value));
  return { judged: true, present: found >= 0.6 && numbersOk, found };
}

/** The items (as { id, text }) that are not in `text`. */
function missing(items, text) {
  const bag = bagOf(text);
  return items.filter((item) => { const result = check(item.text, bag); return result.judged && !result.present; });
}

module.exports = { tokens, numbersOf, bagOf, check, missing };
