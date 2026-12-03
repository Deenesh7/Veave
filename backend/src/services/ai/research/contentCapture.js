/**
 * Content capture: what each page the research browser read actually says, cleaned and kept with its source.
 *
 * The page text the browser extracts is already free of menus, footers, scripts and cookie banners (it is read from the rendered page's
 * content blocks). This step turns it into sections (a heading and what follows it), removes what remains of boilerplate (lines that repeat on
 * several pages, cookie / privacy / copyright / share-button text), drops repeated paragraphs, keeps tables and structured data, and records
 * the page's address and the time it was read. Nothing is rewritten and nothing is added.
 */
const { classifyHost, hostOf } = require('./browser/search');

const BOILERPLATE = /^(?:accept(?: all)? cookies?|we use cookies|this (?:web)?site uses cookies|cookie (?:policy|settings|preferences)|privacy policy|terms (?:and|&) conditions|terms of (?:use|service)|all rights reserved|copyright\s*©?|©\s*\d{4}|skip to (?:main )?content|back to top|share (?:this|on)|follow us|subscribe(?: to our newsletter)?|read more|click here|learn more|view all|loading\.{0,3}|sitemap|powered by|designed (?:and developed )?by|sign in|log ?in|register|search\.{0,3}|menu|home)\b/i;
const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Lines of a page ("# heading", "- bullet", paragraph) as sections. */
function sectionsOf(text, { maxSections = 24, maxChars = 1400 } = {}) {
  const sections = [];
  let current = { heading: '', level: 0, paragraphs: [], bullets: [] };
  const flush = () => { if (current.paragraphs.length || current.bullets.length) sections.push(current); current = { heading: '', level: 0, paragraphs: [], bullets: [] }; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { flush(); current.heading = heading[2].trim().slice(0, 160); current.level = heading[1].length; continue; }
    if (BOILERPLATE.test(line) && line.length < 90) continue;
    if (line.startsWith('- ')) current.bullets.push(line.slice(2).trim().slice(0, 400));
    else current.paragraphs.push(line.slice(0, 900));
  }
  flush();
  return sections.slice(0, maxSections).map((section) => {
    let used = 0;
    const take = (list) => list.filter((item) => { used += item.length; return used <= maxChars; });
    return { heading: section.heading, level: section.level, paragraphs: take(section.paragraphs), bullets: take(section.bullets) };
  }).filter((section) => section.paragraphs.length || section.bullets.length);
}

/**
 * @param pages  the pages the browser read ([...session.pages.values()])
 * @param input  { orgTokens }
 * @returns {{ pages: [{ pageName, sourceUrl, host, tier, retrievedAt, description, sections, tables, contacts, structured }], stats }}
 */
function captureContent(pages, { orgTokens = [] } = {}) {
  const unique = [...new Set(pages)].filter((page) => page && page.text && !page.blocked);
  // A line that appears on three or more pages is the site's furniture, not the page's content.
  const counts = new Map();
  for (const page of unique) for (const key of new Set(String(page.text).split('\n').map(norm).filter((line) => line.length >= 12))) counts.set(key, (counts.get(key) || 0) + 1);
  const furniture = new Set([...counts].filter(([, count]) => count >= 3 && unique.length >= 3).map(([key]) => key));
  const seen = new Set();
  const out = [];
  let dropped = 0; let duplicates = 0;
  for (const page of unique) {
    const kept = String(page.text).split('\n').filter((line) => { const key = norm(line); if (furniture.has(key)) { dropped += 1; return false; } return true; }).join('\n');
    const sections = sectionsOf(kept).map((section) => ({
      ...section,
      paragraphs: section.paragraphs.filter((paragraph) => { const key = norm(paragraph); if (key.length < 25) return true; if (seen.has(key)) { duplicates += 1; return false; } seen.add(key); return true; }),
      bullets: section.bullets.filter((bullet) => { const key = norm(bullet); if (key.length < 25) return true; if (seen.has(key)) { duplicates += 1; return false; } seen.add(key); return true; })
    })).filter((section) => section.paragraphs.length || section.bullets.length);
    const url = page.finalUrl || page.url;
    if (!sections.length && !page.tables?.length) continue;
    out.push({
      pageName: String(page.headings?.find((heading) => heading.level === 1)?.text || page.title || url).slice(0, 140), sourceUrl: url, host: hostOf(url), tier: classifyHost(hostOf(url), orgTokens), retrievedAt: page.fetchedAt,
      description: page.description || '', sections, tables: (page.tables || []).slice(0, 4).map((table) => ({ caption: table.caption, header: table.header, rows: table.rows.slice(0, 20) })),
      contacts: page.contacts || null, structured: (page.structured || []).slice(0, 2)
    });
  }
  return { pages: out, stats: { pages: out.length, sections: out.reduce((sum, page) => sum + page.sections.length, 0), furnitureLinesRemoved: dropped, duplicateParagraphsRemoved: duplicates } };
}

module.exports = { captureContent, sectionsOf, BOILERPLATE };
