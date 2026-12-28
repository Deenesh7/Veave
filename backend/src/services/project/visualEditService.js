/**
 * The project visual editor's direct edits (new words in an element, a new image src / link / alt) written into the source with the
 * structured selection and syntax-aware edits, instead of replacing the first matching text anywhere in the project.
 *
 * Each edit names its element with the preview's identity (editRequest.resolveSelection settles it against the files) and is applied
 * with astEdit: only that element's text or that attribute changes. An edit whose element already shows the new value is reported as
 * already applied (the editor sends its whole history again on each save). An edit that cannot be placed exactly (the element is gone
 * or moved, several elements match, its words are worked out by code) is refused with the reason; it never lands on another element.
 *
 * Nothing is saved here: the editor merges the changed files and saves them through its usual project save.
 */
const astEdit = require('../ai/astEdit');
const { resolveSelection, writtenText } = require('../ai/editRequest');
const { ValidationError } = require('../../utils/errors');

const TYPES = new Set(['text', 'attribute']);
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** The literal value of one attribute of a JSX element ('' when it has none, null when code works it out). */
function attributeValue(node, name) {
  const attr = node.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && item.name?.name === name);
  if (!attr) return '';
  if (attr.value?.type === 'StringLiteral') return attr.value.value;
  return astEdit.literalValue(attr.value?.expression);
}

/** The element at the preview's exact position, when it is still a <tag> there (for the "already applied" check). */
function elementAtIdentity(files, selection) {
  if (!selection?.sourceExact || !selection.sourceFile || !selection.sourceLine) return null;
  const file = files.find((item) => item.path === String(selection.sourceFile).replace(/^\/+/, ''));
  if (!file) return null;
  try {
    const ast = astEdit.parseCode(file.path, file.content);
    const tag = String(selection.tagName || '').toLowerCase();
    return astEdit.findElement(file.path, ast, { line: selection.sourceLine, column: selection.sourceColumn, tag: /^[a-z]/.test(tag) ? tag : null });
  } catch {
    return null;
  }
}

/**
 * The words of an element written by code ({item.title}) come from a string in the data: the one string literal with exactly the old
 * words, in the element's own file, else in the other source files. Several such strings: nothing tells which one is meant.
 */
function dataStringFor(files, preferredPath, words) {
  const wanted = squash(words);
  if (!wanted) return { status: 'none' };
  const sources = files.filter((file) => /\.(?:jsx?|tsx?)$/i.test(file.path));
  const ordered = [...sources.filter((file) => file.path === preferredPath), ...sources.filter((file) => file.path !== preferredPath)];
  for (const group of [ordered.slice(0, 1), ordered.slice(1)]) {
    const found = [];
    for (const file of group) {
      let ast;
      try { ast = astEdit.parseCode(file.path, file.content); } catch { continue; }
      for (const node of astEdit.stringLiterals(ast)) if (squash(astEdit.literalValue(node)) === wanted) found.push({ file, node });
    }
    if (found.length === 1) return { status: 'found', ...found[0] };
    if (found.length > 1) return { status: 'ambiguous', places: found.map(({ file, node }) => `${file.path}:${node.loc.start.line}`) };
  }
  return { status: 'none' };
}

function applyOne(files, edit) {
  const selection = edit.selection && typeof edit.selection === 'object' ? edit.selection : null;
  if (!selection) return { status: 'refused', reason: 'The edit does not say which element it is for.' };
  const oldValue = edit.oldValue === undefined || edit.oldValue === null ? '' : String(edit.oldValue);
  const newValue = String(edit.newValue ?? '');
  const atIdentity = elementAtIdentity(files, selection);
  if (edit.type === 'text') {
    if (atIdentity && squash(writtenText(atIdentity)) === squash(newValue)) return { status: 'already' };
  } else if (atIdentity && attributeValue(atIdentity, edit.attribute) === newValue) return { status: 'already' };

  const target = resolveSelection({ ...selection, text: edit.type === 'text' ? oldValue : selection.text }, files);
  if (target.status !== 'resolved') return { status: 'refused', reason: target.reason || 'The element could not be found in the source.' };
  // A direct edit is made where the preview showed the element; it is not moved to another element with the same words.
  if (target.resolvedBy === 'relocated') return { status: 'refused', reason: 'The element is no longer where the preview showed it. Reload the preview and edit it again.' };
  const file = files.find((item) => item.path === target.file);
  let op;
  if (edit.type === 'text') {
    op = target.kind === 'data'
      ? { action: 'js.setString', target: { line: target.line, column: target.column, expect: oldValue.trim() }, value: newValue }
      : { action: 'jsx.setText', target: { line: target.line, column: target.column, tag: target.tag }, value: newValue };
  } else {
    if (target.kind !== 'jsx') return { status: 'refused', reason: 'The attribute of this element is not written in the page source.' };
    op = { action: 'jsx.setAttribute', target: { line: target.line, column: target.column, tag: target.tag }, name: edit.attribute, value: newValue };
  }
  try {
    return { status: 'applied', path: file.path, content: astEdit.apply(file.path, file.content, op) };
  } catch (error) {
    if (!(error instanceof astEdit.AstEditError)) throw error;
    // Words worked out by code: edit them where they are written, in the data, when that place is certain.
    if (edit.type === 'text' && op.action === 'jsx.setText' && /worked out by code/.test(error.message)) {
      const data = dataStringFor(files, file.path, oldValue);
      if (data.status === 'found') {
        const start = data.node.loc.start;
        return { status: 'applied', path: data.file.path, content: astEdit.apply(data.file.path, data.file.content, { action: 'js.setString', target: { line: start.line, column: start.column, expect: oldValue.trim() }, value: newValue }) };
      }
      // The old words are in no data string any more and the new words are: this edit was applied by an earlier save.
      if (data.status === 'none' && dataStringFor(files, file.path, newValue).status !== 'none') return { status: 'already' };
      if (data.status === 'ambiguous') {
        return { status: 'refused', reason: `The words "${squash(oldValue).slice(0, 60)}" of the selected element come from data written in ${data.places.length} places (${data.places.slice(0, 5).join(', ')}), and nothing tells which one is meant. Change them in the code, or ask the AI.` };
      }
    }
    return { status: 'refused', reason: error.message };
  }
}

/**
 * Applies the editor's direct edits to the given files, in order. Returns { files: [changed files], results: [{ status, reason? }] },
 * with conflict: true (and every edit refused) when `projectChanged` says the project was saved after the editor loaded it.
 * edits: [{ type: 'text' | 'attribute', selection, oldValue, newValue, attribute? }]
 */
function resolveVisualEdits({ files = [], edits = [], projectChanged = false } = {}) {
  if (!Array.isArray(edits)) throw new ValidationError('The edits must be a list.');
  // The project was saved after the editor loaded it: every selection may point at old code, so nothing is placed.
  if (projectChanged) {
    const reason = 'The project changed after the editor was opened (in another tab or by an AI edit), so the selected elements may no longer be where the editor shows them. Nothing was saved: reload the editor and make the change again.';
    return { files: [], results: edits.map(() => ({ status: 'refused', reason })), conflict: true };
  }
  let current = (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file.path === 'string')
    .map((file) => ({ ...file, content: typeof file.content === 'string' ? file.content : '' }));
  const changed = new Set();
  const results = edits.map((edit) => {
    if (!edit || !TYPES.has(edit.type)) return { status: 'refused', reason: 'Unknown kind of edit.' };
    if (edit.type === 'attribute' && (!/^[A-Za-z_][\w:-]*$/.test(String(edit.attribute || '')) || /^on[A-Z]/.test(edit.attribute))) return { status: 'refused', reason: 'This attribute cannot be set here.' };
    const outcome = applyOne(current, edit);
    if (outcome.status === 'applied') {
      current = current.map((file) => (file.path === outcome.path ? { ...file, content: outcome.content } : file));
      changed.add(outcome.path);
      return { status: 'applied', path: outcome.path };
    }
    return outcome;
  });
  return { files: current.filter((file) => changed.has(file.path)), results };
}

module.exports = { resolveVisualEdits };
