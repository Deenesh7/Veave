/**
 * What the owner sees in history for a change: their own words. The stored instruction of a document job is the owner's note followed by
 * the long brief written for the AI ("My request: <note>\n\nUse the content I selected from the document ..."), which is not shown.
 */
function ownerRequest(instruction) {
  // The studio adds "PAGE CONTEXT: ..." (and the page's current text) after what the owner typed; the owner's words come before it.
  const typed = String(instruction || '').split(/\n\s*\n\s*PAGE CONTEXT:/)[0].replace(/^In section [^:\n]*: /, '').trim();
  const text = typed || String(instruction || '');
  const own = text.match(/^(?:In section [^:\n]*: )?My request: ([\s\S]*?)\n\n/);
  if (own) return own[1].trim();
  const document = text.match(/(?:from|of) the document "([^"]+)" \(([^)]+)\)/);
  if (document && /^(?:In section [^:\n]*: )?(?:Use the content I selected|Build ONE showcase section)/.test(text)) return `Content from "${document[1]}" (${document[2]})`;
  return text;
}

module.exports = { ownerRequest };
