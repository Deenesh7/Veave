import React, { useEffect, useRef, useState } from 'react';
import { SAMPLES, TOKENS } from './sectionLibraryData';

const DESKTOP = 1040; // the width a card's composition is drawn at before it is scaled down to the card

const token = (value) => {
  const m = /^(scene|avatar):(\d+)$/.exec(String(value || ''));
  if (!m) return value || '';
  const list = TOKENS[m[1]];
  return list[Number(m[2]) % list.length];
};
// The preview sits inside a clickable card, so nothing in it may itself be a button, a link or a form (invalid nesting); they keep their classes and look.
const AS = { button: 'span', a: 'span', form: 'div' };
// Attributes that make sense in a picture of the section (others, like handlers, are left out).
const KEEP = new Set(['type', 'name', 'placeholder', 'rows', 'aria-label']);

/** The sample content a template is previewed with: the category's sample copy, cut to what the template shows. */
export function sampleFor(template) {
  const base = SAMPLES[template.category] || {};
  const items = (base.items || []).slice(0, template.items || 0).map((item, i) => {
    const next = { ...item };
    if (!template.cardPics) delete next.image;
    else if (!next.image) next.image = `${template.category === 'team' || template.category === 'testimonials' ? 'avatar' : 'scene'}:${i}`;
    return next;
  });
  return { ...base, items, pictures: Array.from({ length: template.pics || 0 }, (_, i) => ({ src: `scene:${i + (template.category === 'intro' ? 0 : 3)}`, alt: '' })), videos: [] };
}

function videoBox(classes, key, n) {
  return (
    <div key={key} className={`relative aspect-video overflow-hidden bg-neutral-900 ${classes || ''}`}>
      <img src={token(`scene:${(n || 0) + 2}`)} alt="" className="absolute inset-0 h-full w-full object-cover opacity-80" />
      <div className="absolute inset-0 flex items-center justify-center"><span className="rounded-full bg-white/90 px-5 py-2.5 text-sm font-semibold text-neutral-900 shadow">&#9654; Add your video</span></div>
    </div>
  );
}

/** Mirrors the backend renderer (sectionLibrary/dsl.js) with React elements. */
function render(node, ctx, key) {
  if (typeof node === 'string') return node;
  const { content, item } = ctx;
  switch (node.$) {
    case 'v': { const value = content[node.p]; return value ? React.createElement(AS[node.t] || node.t, { key, className: node.c }, value) : null; }
    case 'f': { const value = item?.[node.f]; return value ? React.createElement(AS[node.t] || node.t, { key, className: node.c }, value) : null; }
    case 'pic': { const src = content.pictures?.[node.i]?.src; return src ? <img key={key} src={token(src)} alt="" className={node.c} /> : null; }
    case 'ipic': return item?.image ? <img key={key} src={token(item.image)} alt="" className={node.c} /> : null;
    case 'vid': return videoBox(node.c, key, node.i);
    case 'ivid': return videoBox(node.c, key, ctx.index);
    case 'map': return (
      <div key={key} className={`relative aspect-[4/3] overflow-hidden bg-neutral-100 ${node.c || ''}`}>
        <img src={TOKENS.map} alt="" className="absolute inset-0 h-full w-full object-cover" />
        <div className="absolute inset-0 flex items-center justify-center"><span className="rounded-full bg-white px-4 py-2 text-sm font-semibold text-neutral-900 shadow">Your address appears here</span></div>
      </div>
    );
    case 'each': return (content.items || []).slice(node.from || 0, node.to === undefined ? undefined : node.to).flatMap((entry, i) => (node.k || []).map((child, j) => render(child, { ...ctx, item: entry, index: (node.from || 0) + i }, `${key}.${i}.${j}`)));
    default: {
      const props = { key, className: node.c || undefined };
      const tag = AS[node.t] || node.t;
      Object.entries(node.a || {}).forEach(([name, value]) => { if (KEEP.has(name) || name === 'hidden') props[name] = value; });
      if (node.t === 'input' || node.t === 'textarea') { props.readOnly = true; props.tabIndex = -1; }
      if (['input', 'img', 'br', 'hr'].includes(tag)) return React.createElement(tag, props);
      return React.createElement(tag, props, ...(node.k || []).map((child, i) => render(child, ctx, `${key}.${i}`)).flat());
    }
  }
}

/** A template's real composition (the classes the website gets), drawn at desktop width and scaled to fit its card. */
export function TreePreview({ template, height = 230 }) {
  const box = useRef(null);
  const inner = useRef(null);
  const [fit, setFit] = useState({ scale: 0.25 });
  useEffect(() => {
    const measure = () => {
      if (!box.current || !inner.current) return;
      const scale = box.current.clientWidth / DESKTOP;
      setFit({ scale });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (observer && box.current) observer.observe(box.current);
    return () => observer?.disconnect();
  }, [template.gid]);
  const ctx = { content: sampleFor(template), item: null, index: 0 };
  return (
    <div ref={box} className="relative w-full overflow-hidden bg-white" style={{ height }}>
      <div ref={inner} aria-hidden="true" className="pointer-events-none origin-top-left bg-white text-neutral-900" style={{ width: DESKTOP, transform: `scale(${fit.scale})` }}>
        {render(template.node, ctx, 'r')}
      </div>
    </div>
  );
}
