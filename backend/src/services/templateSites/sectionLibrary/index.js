/**
 * The registry of the "Add a section" library: one entry per sidebar category, each with its filter chips, its templates and what AI can
 * adapt for it. Images keeps its own catalogue (templateImageLayouts) and is listed here with the same shape, so the studio treats every
 * category alike. A template's global id is "category/id" ("team/three-column"; Images: "images/gallery-masonry").
 */
const image = require('../templateImageLayouts');
const { needsOf } = require('./dsl');

const ORDER = ['intro', 'about', 'contact', 'team', 'faqs', 'products', 'services', 'images', 'portfolio', 'testimonials', 'videos'];
const IMAGE_FILTERS = ['Gallery', 'Balanced', 'Feature', 'Flowing'];

const imageCategory = () => ({
  id: 'images', name: 'Images', filters: IMAGE_FILTERS, ai: { pictures: true, text: false },
  templates: image.LAYOUTS.map((layout) => ({ id: layout.id, name: layout.name, filters: [layout.group], engine: 'images', pics: image.sizeOf(layout), cycle: Boolean(layout.cycle),
    desc: layout.cycle ? 'Fits any number of pictures, in the order you add them.' : `${layout.slots.length} pictures in a composed layout.` }))
});

const LOADERS = { intro: () => require('./intro'), about: () => require('./about'), contact: () => require('./contact'), team: () => require('./team'), faqs: () => require('./faqs'), products: () => require('./products'),
  services: () => require('./services'), images: imageCategory, portfolio: () => require('./portfolio'), testimonials: () => require('./testimonials'), videos: () => require('./videos') };

let cache = null;
function categories() {
  if (cache) return cache;
  cache = ORDER.map((id) => {
    const category = LOADERS[id]();
    return { ...category, templates: category.templates.map((template) => ({ ...template, category: id, categoryName: category.name, gid: `${id}/${template.id}`, engine: template.engine || 'tree' })) };
  });
  return cache;
}
const getCategory = (id) => categories().find((category) => category.id === id) || null;
function getTemplate(gid) {
  const [categoryId, ...rest] = String(gid || '').split('/');
  const category = getCategory(categoryId);
  return category?.templates.find((template) => template.id === rest.join('/')) || null;
}
/** What the studio needs to list and preview the library (the tree is included; no site content is). */
const catalog = () => categories().map(({ id, name, filters, ai, templates }) => ({ id, name, filters, ai, templates: templates.map(({ category, gid, id: tid, name: tname, filters: tf, desc, items, fixed, pics, videos, cardPics, cardVideos, engine, node, cycle }) => ({ category, gid, id: tid, name: tname, filters: tf, desc, items: items || 0, fixed: Boolean(fixed), pics: pics || 0, videos: videos || 0, cardPics: Boolean(cardPics), cardVideos: Boolean(cardVideos), engine, ...(cycle ? { cycle: true } : {}), ...(node ? { node } : {}) })) }));

module.exports = { ORDER, categories, getCategory, getTemplate, catalog, needsOf };
