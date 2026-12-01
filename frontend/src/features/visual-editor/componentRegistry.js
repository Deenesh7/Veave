// The component registry the preview reports (see veaveComponentRuntime in utils/codeTransformer.js), indexed for the
// editor: pages, sections and components with their files, parents, children, props and DOM elements.

export const EMPTY_REGISTRY = Object.freeze({
  version: 0,
  route: '/',
  pageId: null,
  pageComponentId: null,
  builtAt: 0,
  truncated: false,
  nodes: {},
  rootIds: [],
  byDomId: {},
  byFile: {},
  bySection: {},
  byPage: {},
});

const SECTION_KINDS = new Set(['section', 'header', 'nav', 'footer']);

const push = (map, key, value) => {
  if (!key) return;
  (map[key] || (map[key] = [])).push(value);
};

/** Index the raw list of nodes sent by the preview. */
export function indexRegistry(raw) {
  if (!raw || !Array.isArray(raw.nodes)) return EMPTY_REGISTRY;
  const nodes = {};
  const rootIds = [];
  const byDomId = {};
  const byFile = {};
  const bySection = {};
  const byPage = {};
  for (const node of raw.nodes) {
    if (!node || !node.id) continue;
    nodes[node.id] = { ...node, childrenIds: [...(node.childrenIds || [])], domIds: [...(node.domIds || [])] };
  }
  for (const node of Object.values(nodes)) {
    if (!node.parentId || !nodes[node.parentId]) rootIds.push(node.id);
    // A component's root elements map to it; a DOM element that is its own node (a <section>) maps to itself first.
    for (const domId of node.domIds) if (!byDomId[domId] || domId === node.id) byDomId[domId] = node.id;
    push(byFile, node.filePath, node.id);
    if (node.usage?.fileName && node.usage.fileName !== node.filePath) push(byFile, node.usage.fileName, node.id);
    push(bySection, node.sectionId, node.id);
    push(byPage, node.pageId, node.id);
  }
  return {
    version: raw.version || 0,
    route: raw.route || '/',
    pageId: raw.pageId || null,
    pageComponentId: raw.pageComponentId || null,
    builtAt: raw.builtAt || Date.now(),
    truncated: Boolean(raw.truncated),
    nodes,
    rootIds,
    byDomId,
    byFile,
    bySection,
    byPage,
  };
}

/** Nodes from the root down to `id` (inclusive). */
export function componentAncestry(registry, id) {
  const chain = [];
  const seen = new Set();
  for (let node = registry?.nodes?.[id]; node && !seen.has(node.id); node = registry.nodes[node.parentId]) {
    seen.add(node.id);
    chain.unshift(node);
  }
  return chain;
}

/** The nearest page, section and component around a node. */
export function componentContext(registry, id) {
  const chain = componentAncestry(registry, id);
  const reversed = [...chain].reverse();
  return {
    chain,
    page: reversed.find((node) => node.isPage || node.kind === 'page') || null,
    section: reversed.find((node) => SECTION_KINDS.has(node.kind)) || null,
    component: reversed.find((node) => node.type === 'component') || null,
  };
}

/** The registry node for a selected element: its component (or section) by ID, else by one of its DOM element IDs. */
export function findNodeForElement(registry, element) {
  if (!registry || !element) return null;
  if (element.selectionScope === 'component' && registry.nodes[element.componentId]) return registry.nodes[element.componentId];
  const byDom = registry.byDomId[element.elementId];
  if (byDom && registry.nodes[byDom]) return registry.nodes[byDom];
  return registry.nodes[element.componentId] || null;
}

const signature = (node) => `${node.type}|${node.name}|${node.filePath || ''}|${node.pageId || ''}`;

/**
 * IDs are derived from the component tree, so they survive re-renders and source edits. When the structure above a
 * component changes (a wrapper added, a sibling inserted before it), its ID changes too; this maps old IDs to the node that
 * is most likely the same one: same kind of node, name, file and page, then the same position among those.
 */
export function reconcileRegistry(previous, next) {
  const aliases = {};
  if (!previous?.nodes || !next?.nodes) return aliases;
  const nextBySignature = {};
  for (const node of Object.values(next.nodes)) push(nextBySignature, signature(node), node);
  const prevBySignature = {};
  for (const node of Object.values(previous.nodes)) push(prevBySignature, signature(node), node);
  for (const [key, olds] of Object.entries(prevBySignature)) {
    const candidates = nextBySignature[key];
    if (!candidates) continue;
    const stillThere = new Set(olds.filter((node) => next.nodes[node.id]).map((node) => node.id));
    const free = candidates.filter((node) => !previous.nodes[node.id]);
    const gone = olds.filter((node) => !stillThere.has(node.id));
    gone.forEach((node, index) => {
      // Same position among the ones that disappeared, else the closest usage line.
      let match = free.length === gone.length ? free[index] : null;
      if (!match && free.length) {
        const line = node.usage?.lineNumber || node.line || 0;
        match = [...free].sort((a, b) => Math.abs((a.usage?.lineNumber || a.line || 0) - line) - Math.abs((b.usage?.lineNumber || b.line || 0) - line))[0];
      }
      if (match) aliases[node.id] = match.id;
    });
  }
  return aliases;
}

/** Plain summary of a node for prompts and the inspector (no props, no DOM IDs). */
export function describeNode(node) {
  if (!node) return null;
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    type: node.type,
    filePath: node.filePath || null,
    line: node.line || null,
    usageFile: node.usage?.fileName || null,
    usageLine: node.usage?.lineNumber || null,
  };
}
