const navigationAudit = require('./navigationAudit');

/**
 * Brings the clone's navigation in line with the real website's menu.
 *
 * navigationAudit finds the differences (menu entries that are not linked, links that go to the wrong page, folder headings that go
 * nowhere). The fix is a small edit of the project's own navigation component, so the model makes it, with the findings and the real
 * menu as the specification. The edit is kept only when a second render of the menu shows FEWER differences and the component still
 * renders; otherwise the project is left as it was.
 */

const NAV_COMPONENT = /(?:^|\/)(?:[\w-]*(?:nav|header|menu|masthead)[\w-]*)\.(?:jsx?|tsx?)$/i;
const issueCount = (result) => result.missing.length + result.wrong.length;

/** The file that draws the main menu: the navigation component that links to the most of the pages the menu already reaches. */
function pickNavigationFile(files, renderedPaths) {
  const norm = (value) => String(value || '/').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase() || '/';
  const wanted = new Set(renderedPaths.map(norm));
  return files
    .filter((file) => file.encoding !== 'base64' && typeof file.content === 'string' && file.content.length > 0 && NAV_COMPONENT.test(file.path) && !/\/pages\//.test(file.path) && /export\s+default/.test(file.content))
    .map((file) => ({ file, score: [...file.content.matchAll(/['"`](\/[^'"`\s]*)['"`]/g)].filter((match) => wanted.has(norm(match[1]))).length }))
    .sort((x, y) => y.score - x.score)[0]?.file || null;
}

function buildMessages({ file, real, findings }) {
  return [
    { role: 'system', content: 'You edit one React navigation component so that its menu matches the real website\'s menu. Change ONLY what the findings list: add the missing entries (keep the existing structure, data arrays, styling and class names; put an entry where it belongs: a top-level item in the menu order of the real menu, a child under the folder it belongs to), and point wrong links at the right pages. Check that every entry is actually RENDERED: a list may hold entries that the JSX never draws (for example a .slice() that cuts it short), and a folder heading that links to \"/\" must link to the page the real menu sends it to. Never remove existing entries, never invent pages, and use only react-router-dom <Link> with the paths given. Reply with the COMPLETE corrected file in one fenced code block and nothing else.' },
    { role: 'user', content: `File: ${file.path}\n\nThe real menu, in order (label -> page the project has):\n${real.map((item) => `- ${item.label} -> ${item.path}`).join('\n')}\n\nFindings to fix:\n${findings}\n\nCurrent file:\n\`\`\`jsx\n${file.content}\n\`\`\`` }
  ];
}

function extractFile(completion) {
  const text = typeof completion === 'string' ? completion : completion?.content || completion?.choices?.[0]?.message?.content || '';
  const match = String(text).match(/```(?:jsx?|tsx?|javascript|typescript)?\s*\n([\s\S]*?)```/);
  return match ? match[1].trimEnd() + '\n' : null;
}

/**
 * @param audit   async (files) => audit result (the caller renders the project and compares with the real menu)
 * @param ask     async (messages) => completion
 * @returns {Promise<{ files, changed, before, after, note }>}
 */
async function repairNavigation({ files, real, audit, ask, signal }) {
  const before = await audit(files);
  if (!issueCount(before)) return { files, changed: false, before, after: before, note: null };
  const findings = navigationAudit.describe(before);
  const renderedPaths = [...new Set([...(before.rendered || [])])];
  const target = pickNavigationFile(files, renderedPaths);
  if (!target || typeof ask !== 'function') return { files, changed: false, before, after: before, note: `Navigation differs from the real site and could not be repaired automatically: ${findings}` };
  const entries = real.map((item) => ({ label: item.label, path: before.targets?.[item.path] || item.path }));
  signal?.throwIfAborted?.();
  const completion = await ask(buildMessages({ file: target, real: entries, findings: `${before.missing.map((item) => `- Add "${item.label}" -> ${item.path}`).join('\n')}${before.wrong.length ? `\n${before.wrong.map((item) => `- "${item.label}" currently goes to ${item.has}; it must go to ${item.wants}`).join('\n')}` : ''}` }));
  const content = extractFile(completion);
  if (!content || !/export\s+default/.test(content) || content.length < target.content.length * 0.6) {
    return { files, changed: false, before, after: before, note: 'The navigation edit was not usable; the menu was left as it was.' };
  }
  const candidate = files.map((file) => (file === target ? { ...file, content } : file));
  let after;
  try { after = await audit(candidate); } catch { return { files, changed: false, before, after: before, note: 'The edited navigation could not be rendered; the menu was left as it was.' }; }
  if (issueCount(after) < issueCount(before)) {
    return { files: candidate, changed: true, before, after, path: target.path, note: `Navigation repaired in ${target.path}: ${issueCount(before)} difference(s) from the real menu -> ${issueCount(after)}.` };
  }
  return { files, changed: false, before, after: before, note: 'The navigation edit did not bring the menu closer to the real one; the menu was left as it was.' };
}

module.exports = { repairNavigation, pickNavigationFile, extractFile };
