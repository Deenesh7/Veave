/**
 * The template language of the section library, and its renderer.
 *
 * A template is DATA: a tree of nodes. Nothing in it is a website's own content; the content (headings, texts, pictures, cards) is filled
 * in when the template is previewed or inserted. Two renderers read the same tree: `renderJsx` here (the code the page receives) and the
 * studio's preview (sectionLibraryData.js in the frontend, generated from this folder by scripts/syncSectionLibrary.cjs), so the card the owner
 * clicks shows the classes the website will really get.
 *
 * Nodes
 *   { t, c, a?, x?, k? }     an element: tag, classes, plain attributes (a), code attributes (x, e.g. onSubmit), children (k)
 *   'text'                   literal text
 *   V(p, tag, c)             a value of the content: heading, eyebrow, text, text2, cta1, cta2, email, phone, address, hours ...
 *                            (omitted when the content has none; tag 'a' makes a link, its attributes may use {email} {phone})
 *   PIC(i, c) / VID(i, c)    the i-th picture / video of the content, outside the cards
 *   EACH({from,to}, ...k)    the children once for every card (item) of the content, between from and to
 *   F(f, tag, c)             a text field of the current card: title, sub, text, kicker, stat, statLabel, price, quote, cta
 *   IPIC(c) / IVID(c)        the picture / video of the current card
 *   MAP(c)                   a map of the content's address (a painted map when the address is only a sample)
 */
const el = (t, c, ...k) => ({ t, c, k: k.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false) });
const withAttrs = (node, a = {}, x = {}) => ({ ...node, a, x });
const V = (p, t = 'p', c = '', a) => ({ $: 'v', p, t, c, ...(a ? { a } : {}) });
const F = (f, t = 'p', c = '') => ({ $: 'f', f, t, c });
const PIC = (i, c = '') => ({ $: 'pic', i, c });
const IPIC = (c = '') => ({ $: 'ipic', c });
const VID = (i, c = '') => ({ $: 'vid', i, c });
const IVID = (c = '') => ({ $: 'ivid', c });
const MAP = (c = '') => ({ $: 'map', c });
const EACH = (range, ...k) => ({ $: 'each', ...range, k: k.flat(Infinity).filter(Boolean) });

const VOID = new Set(['img', 'input', 'br', 'hr']);
const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');
// Only what would end the attribute (a quote) or start an entity is escaped: Tailwind reads the raw text, so `[&::marker]` must stay as written.
const attr = (value) => String(value ?? '').replace(/"/g, '&quot;').replace(/&(?=#?\w+;)/g, '&amp;');

/** A YouTube or Vimeo address as an embeddable one, or '' when it is neither. */
function embedOf(url) {
  const s = String(url || '');
  const yt = /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{6,})/.exec(s);
  if (yt) return `https://www.youtube-nocookie.com/embed/${yt[1]}`;
  const vm = /vimeo\.com\/(?:video\/)?(\d+)/.exec(s);
  return vm ? `https://player.vimeo.com/video/${vm[1]}` : '';
}
const isFile = (url) => /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(String(url || ''));

const interpolate = (text, content) => String(text).replace(/\{(\w+)\}/g, (_, key) => String(content[key] ?? ''));
const attrs = (node, content = {}) => {
  const parts = [];
  if (node.c) parts.push(`className="${attr(node.c)}"`);
  for (const [key, value] of Object.entries(node.a || {})) parts.push(value === true ? key : `${key}="${attr(interpolate(value, content))}"`);
  for (const [key, value] of Object.entries(node.x || {})) parts.push(`${key}={${value}}`);
  return parts.length ? ` ${parts.join(' ')}` : '';
};

const itemsOf = (node, ctx) => {
  const all = ctx.content.items || [];
  return all.slice(node.from || 0, node.to === undefined ? all.length : node.to);
};

/** One node as lines of JSX (an empty list when the content has nothing for it). */
function lines(node, ctx) {
  if (typeof node === 'string') return [esc(node)];
  const { content, item } = ctx;
  switch (node.$) {
    case 'v': {
      const value = content[node.p];
      if (value === undefined || value === null || value === '') return [];
      return [`<${node.t}${attrs(node, content)}>${esc(value)}</${node.t}>`];
    }
    case 'f': {
      const value = item?.[node.f];
      if (value === undefined || value === null || value === '') return [];
      return [`<${node.t}${attrs(node, content)}>${esc(value)}</${node.t}>`];
    }
    case 'pic': {
      const src = content.pictures?.[node.i];
      return src ? [`<img src="${attr(src.src)}" alt="${attr(src.alt || '')}" loading="lazy" className="${attr(node.c)}" />`] : [];
    }
    case 'ipic': {
      const src = item?.image;
      return src ? [`<img src="${attr(src)}" alt="${attr(item.imageAlt || item.title || '')}" loading="lazy" className="${attr(node.c)}" />`] : [];
    }
    case 'vid': return video(content.videos?.[node.i] || '', node.c, ctx, node.i);
    case 'ivid': return video(item?.video || '', node.c, ctx, ctx.index);
    case 'map': return map(node.c, ctx);
    case 'each': {
      const out = [];
      itemsOf(node, ctx).forEach((entry, i) => {
        const index = (node.from || 0) + i;
        node.k.forEach((child) => out.push(...lines(child, { ...ctx, item: entry, index })));
      });
      return out;
    }
    default: {
      const open = `<${node.t}${attrs(node, content)}`;
      if (VOID.has(node.t)) return [`${open} />`];
      const kids = (node.k || []).flatMap((child) => lines(child, ctx));
      if (!kids.length) return [`${open}></${node.t}>`];
      if (kids.length === 1 && !/^[<{]/.test(kids[0])) return [`${open}>${kids[0]}</${node.t}>`];
      return [`${open}>`, ...kids.map((line) => `  ${line}`), `</${node.t}>`];
    }
  }
}

/** A video: the owner's own address when there is one, else a clear "add your video" block (never a broken player). */
function video(url, classes, ctx, n) {
  const box = `relative aspect-video overflow-hidden bg-neutral-900 ${classes || ''}`.trim();
  const embed = embedOf(url);
  if (embed) return [`<div className="${attr(box)}">`, `  <iframe src="${attr(embed)}" title="Video" loading="lazy" allow="accelerometer; encrypted-media; picture-in-picture" allowFullScreen className="absolute inset-0 h-full w-full border-0"></iframe>`, '</div>'];
  if (isFile(url)) return [`<div className="${attr(box)}">`, `  <video src="${attr(url)}" controls preload="metadata" playsInline className="absolute inset-0 h-full w-full object-cover"></video>`, '</div>'];
  const poster = ctx.placeholder ? ctx.placeholder(n || 0) : '';
  return [`<div className="${attr(box)}" data-video-placeholder>`, poster ? `  <img src="${attr(poster)}" alt="" className="absolute inset-0 h-full w-full object-cover opacity-80" />` : null,
    '  <div className="absolute inset-0 flex items-center justify-center">', '    <span className="rounded-full bg-white/90 px-5 py-2.5 text-sm font-semibold text-neutral-900 shadow">&#9654; Add your video</span>', '  </div>', '</div>'].filter(Boolean);
}

function map(classes, ctx) {
  const box = `relative aspect-[4/3] overflow-hidden bg-neutral-100 ${classes || ''}`.trim();
  const { content } = ctx;
  if (content.addressIsReal && content.address) {
    return [`<div className="${attr(box)}">`, `  <iframe src="${attr(`https://www.google.com/maps?q=${encodeURIComponent(content.address)}&output=embed`)}" title="Map" loading="lazy" className="absolute inset-0 h-full w-full border-0"></iframe>`, '</div>'];
  }
  return [`<div className="${attr(box)}" data-map-placeholder>`, ctx.mapPicture ? `  <img src="${attr(ctx.mapPicture)}" alt="Map" className="absolute inset-0 h-full w-full object-cover" />` : null,
    '  <div className="absolute inset-0 flex items-center justify-center"><span className="rounded-full bg-white px-4 py-2 text-sm font-semibold text-neutral-900 shadow">Your address appears here</span></div>', '</div>'].filter(Boolean);
}

/** The JSX of a template with its content: a complete `<section>` preceded by a comment naming it. */
function renderJsx(template, content, helpers = {}) {
  const ctx = { content, item: null, index: 0, ...helpers };
  const root = { ...template.node, a: { ...(template.node.a || {}), 'data-section-template': template.id, 'data-section-category': template.category, ...(helpers.domId ? { id: helpers.domId } : {}), 'aria-label': content.label || template.name } };
  const body = lines(root, ctx).join('\n');
  return `{/* ${template.categoryName}: ${template.name} */}\n${body}`;
}

/** How many cards and pictures a template shows for a content (the content builder fills exactly these). */
const needsOf = (template, available = 0) => {
  const cards = template.items ? (template.fixed ? template.items : Math.max(template.items, Math.min(available, template.max || 12))) : 0;
  return { cards, pictures: template.pics || 0, videos: template.videos || 0, cardPictures: template.cardPics ? cards : 0, cardVideos: template.cardVideos ? cards : 0 };
};

module.exports = { el, withAttrs, V, F, PIC, IPIC, VID, IVID, MAP, EACH, renderJsx, needsOf, lines, embedOf, esc, attr };
