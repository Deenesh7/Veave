// A list item's identity carries its key, and the key is often a field the owner can edit (a card's title). When a saved text change
// renames that field, the preview still reports the old key for the same element until it is rebuilt. This remembers old -> new, so a
// selection keeps pointing at the same item through renames instead of being declared "not in this list any more".
const aliases = new Map();
const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

export function noteRename(oldText, newText) {
  const from = norm(oldText); const to = norm(newText);
  if (!from || !to || from === to) return;
  aliases.set(from, to);
  for (const [key, value] of aliases) if (value === from) aliases.set(key, to);
  if (aliases.size > 200) aliases.delete(aliases.keys().next().value);
}

const current = (key) => {
  let value = norm(key);
  for (let step = 0; step < 6 && aliases.has(value); step += 1) value = aliases.get(value);
  return value;
};

/** The same ref / source with its item key(s) brought up to date. Anything without a renamed key is returned unchanged. */
export function rekey(value) {
  const identity = value && typeof value === 'object' ? value.identity : null;
  if (!identity || !aliases.size) return value;
  const chain = Array.isArray(identity.itemChain) ? identity.itemChain.map((link) => (link && link.key !== undefined && current(link.key) !== norm(link.key) ? { ...link, key: current(link.key) } : link)) : identity.itemChain;
  const itemKey = identity.itemKey !== null && identity.itemKey !== undefined ? (current(identity.itemKey) !== norm(identity.itemKey) ? current(identity.itemKey) : identity.itemKey) : identity.itemKey;
  if (itemKey === identity.itemKey && chain === identity.itemChain) return value;
  // keyRenamed tells the server that a key it does not find is this item under its old name, so it may use the item's place in the list.
  return { ...value, identity: { ...identity, itemKey, itemChain: chain, keyRenamed: true } };
}

export const resetAliases = () => aliases.clear();

/** Sources of the texts of ONE save, in the order the server applies them: each one sees the renames made by the texts before it. */
export function sequenceSources(items) {
  const pending = [];
  return items.map((item) => {
    let source = item.source;
    for (const [from, to] of pending) {
      const identity = source && source.identity;
      if (identity && norm(identity.itemKey) === from) source = { ...source, identity: { ...identity, itemKey: to, itemChain: Array.isArray(identity.itemChain) ? identity.itemChain.map((link) => (link && norm(link.key) === from ? { ...link, key: to } : link)) : identity.itemChain, keyRenamed: true } };
    }
    pending.push([norm(item.oldText ?? item.old), norm(item.newText ?? item.next)]);
    return { ...item, source };
  });
}
