// Pure edits of a website plan (the same shape the server validates). Every function returns a new plan.
const clone = (plan) => JSON.parse(JSON.stringify(plan));
const uid = (prefix) => `${prefix}-${Math.random().toString(36).slice(2, 7)}`;

export const blankSection = (heading = 'New section') => ({ id: uid('section'), heading, type: 'text', purpose: '', sourceItemIds: [], imageIds: [], imagePlacement: 'none', imageNote: '', contentNote: '', aiSuggestions: [], interactive: [], cta: null, missing: [] });

export function setPath(plan, mutate) { const next = clone(plan); mutate(next); return next; }

export const addPage = (plan, title = 'New page') => setPath(plan, (draft) => { draft.pages.push({ id: uid('page'), title, slug: '', navLabel: title, showInNav: true, objective: '', sections: [blankSection('Introduction')], callsToAction: [] }); });
export const removePage = (plan, pageId) => setPath(plan, (draft) => { draft.pages = draft.pages.filter((page) => page.id !== pageId); });
export const movePage = (plan, pageId, delta) => setPath(plan, (draft) => { const at = draft.pages.findIndex((page) => page.id === pageId); const to = at + delta; if (at < 0 || to < 0 || to >= draft.pages.length) return; const [page] = draft.pages.splice(at, 1); draft.pages.splice(to, 0, page); });
export const updatePage = (plan, pageId, fields) => setPath(plan, (draft) => { Object.assign(draft.pages.find((page) => page.id === pageId) || {}, fields); });

export const addSection = (plan, pageId) => setPath(plan, (draft) => { draft.pages.find((page) => page.id === pageId)?.sections.push(blankSection()); });
export const removeSection = (plan, pageId, sectionId) => setPath(plan, (draft) => { const page = draft.pages.find((entry) => entry.id === pageId); if (page) page.sections = page.sections.filter((section) => section.id !== sectionId); });
export const moveSection = (plan, pageId, sectionId, delta) => setPath(plan, (draft) => { const page = draft.pages.find((entry) => entry.id === pageId); if (!page) return; const at = page.sections.findIndex((section) => section.id === sectionId); const to = at + delta; if (at < 0 || to < 0 || to >= page.sections.length) return; const [section] = page.sections.splice(at, 1); page.sections.splice(to, 0, section); });
export const updateSection = (plan, pageId, sectionId, fields) => setPath(plan, (draft) => { Object.assign(draft.pages.find((page) => page.id === pageId)?.sections.find((section) => section.id === sectionId) || {}, fields); });

export const removeItem = (plan, pageId, sectionId, itemId) => setPath(plan, (draft) => { const section = draft.pages.find((page) => page.id === pageId)?.sections.find((entry) => entry.id === sectionId); if (section) section.sourceItemIds = section.sourceItemIds.filter((id) => id !== itemId); });
export const addItem = (plan, sectionId, itemId) => setPath(plan, (draft) => {
  for (const page of draft.pages) for (const section of page.sections) section.sourceItemIds = section.sourceItemIds.filter((id) => id !== itemId);
  for (const page of draft.pages) { const section = page.sections.find((entry) => entry.id === sectionId); if (section) section.sourceItemIds.push(itemId); }
  draft.omitted = (draft.omitted || []).filter((entry) => entry.itemId !== itemId);
});
export const omitItem = (plan, itemId, reason = 'left out by the owner') => setPath(plan, (draft) => { draft.omitted = [...(draft.omitted || []).filter((entry) => entry.itemId !== itemId), { itemId, reason }]; });
export const removeImage = (plan, pageId, sectionId, imageId) => setPath(plan, (draft) => { const section = draft.pages.find((page) => page.id === pageId)?.sections.find((entry) => entry.id === sectionId); if (section) section.imageIds = section.imageIds.filter((id) => id !== imageId); });
export const addImage = (plan, sectionId, imageId) => setPath(plan, (draft) => {
  for (const page of draft.pages) { const section = page.sections.find((entry) => entry.id === sectionId); if (section && !section.imageIds.includes(imageId)) { section.imageIds.push(imageId); if (section.imagePlacement === 'none') section.imagePlacement = 'right'; } }
});

/** Content of the documents that no section shows and that was not left out on purpose. */
export function unplacedItems(plan, content) {
  if (!content) return [];
  const mapped = new Set(plan.pages.flatMap((page) => page.sections.flatMap((section) => section.sourceItemIds)));
  const omitted = new Set((plan.omitted || []).map((entry) => entry.itemId));
  return Object.keys(content.items).filter((id) => !mapped.has(id) && !omitted.has(id));
}
export function unplacedImages(plan, content) {
  if (!content) return [];
  const used = new Set([...plan.pages.flatMap((page) => page.sections.flatMap((section) => section.imageIds)), plan.design?.logoImageId].filter(Boolean));
  return Object.values(content.images).filter((image) => !used.has(image.id));
}
export const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const editable = (plan) => { const { coverage, traceability, imageMap, unplacedImages: ignored, ...rest } = plan || {}; return rest; };
