import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FAMILIES } from './sectionLayouts';

/**
 * Draws a section layout template with the section's OWN content (its pictures, names, designations, texts), using the very classes the
 * website receives (the table is synced from the backend), so the owner sees the real result before applying it.
 */
const initials = (name) => String(name || '').split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]).join('').toUpperCase();

function Picture({ record, className }) {
  if (record.thumb) return <img src={record.thumb} alt={record.alt || record.name || ''} className={className} onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }} />;
  return <span className={`flex items-center justify-center bg-black/10 text-lg font-semibold opacity-60 ${className}`}>{initials(record.name) || '·'}</span>;
}

function Card({ tpl, record }) {
  const p = tpl.parts;
  const quote = FAMILIES[tpl.family].structure === 'quote';
  const hasPicture = Boolean(record.thumb || record.image);
  const texts = (record.texts || []).slice(0, 2);
  const who = (
    <>
      {record.name ? <p className={p.title}>{record.name}</p> : null}
      {record.role ? <p className={p.sub}>{record.role}</p> : null}
      {record.price ? <p className={p.price}>{record.price}</p> : null}
    </>
  );
  if (quote) {
    const avatar = hasPicture ? <Picture record={record} className={p.img} /> : null;
    const lines = texts.map((text, i) => (i === 0 ? <blockquote key={i} className={p.text}>{text}</blockquote> : <p key={i} className={`mt-3 ${p.sub}`}>{text}</p>));
    return tpl.side ? (
      <figure className={p.card}>{avatar}<div>{lines}{record.name || record.role ? <figcaption className={p.byline}><div>{who}</div></figcaption> : null}</div></figure>
    ) : (
      <figure className={p.card}>
        <div>{lines}</div>
        {avatar || record.name || record.role ? <figcaption className={p.byline}>{avatar}<div>{who}</div></figcaption> : null}
      </figure>
    );
  }
  const hasBody = record.name || record.role || record.price || texts.length || record.linkLabel;
  return (
    <article className={p.card}>
      {hasPicture || !record.name ? <figure className={p.media}><Picture record={record} className={p.img} /></figure> : null}
      {hasBody ? (
        <div className={p.body}>
          {record.name ? <h3 className={p.title}>{record.name}</h3> : null}
          {record.role ? <p className={p.sub}>{record.role}</p> : null}
          {record.price ? <p className={p.price}>{record.price}</p> : null}
          {texts.map((text, i) => <p key={i} className={p.text}>{text.length > 140 ? `${text.slice(0, 140)}…` : text}</p>)}
          {record.linkLabel ? <span className={p.link}>{record.linkLabel}</span> : null}
        </div>
      ) : null}
    </article>
  );
}

/** The cards of one template. `limit` keeps thumbnails light. */
export function LayoutCards({ tpl, records, limit = 0 }) {
  const shown = limit ? records.slice(0, limit) : records;
  if (tpl.engine === 'classic') {
    const extra = shown.slice(tpl.slots.length);
    return (
      <>
        <div className={tpl.grid}>
          {shown.slice(0, tpl.slots.length).map((record, i) => <figure key={i} className={`overflow-hidden rounded-lg ${tpl.slots[i]}`}><Picture record={record} className="h-full w-full object-cover" /></figure>)}
        </div>
        {extra.length ? <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 md:mt-4 md:gap-4">{extra.map((record, i) => <figure key={i} className="aspect-[4/3] overflow-hidden rounded-lg"><Picture record={record} className="h-full w-full object-cover" /></figure>)}</div> : null}
      </>
    );
  }
  const p = tpl.parts;
  const cards = shown.map((record, i) => <Card key={i} tpl={tpl} record={record} />);
  if (!tpl.carousel) return <div className={p.list}>{cards}</div>;
  return (
    <div className={`relative ${p.list}`}>
      <div className={p.track}>{cards}</div>
      <span aria-hidden="true" className={`${p.button} -left-3 lg:-left-5`}>‹</span>
      <span aria-hidden="true" className={`${p.button} -right-3 lg:-right-5`}>›</span>
    </div>
  );
}

const DESKTOP = 960;

/** A small, scaled-down live drawing of a template for the template list. */
export function Thumbnail({ tpl, records, limit = 6 }) {
  const box = useRef(null);
  const inner = useRef(null);
  const [fit, setFit] = useState({ scale: 0.3, height: 150 });
  useLayoutEffect(() => {
    const measure = () => {
      if (!box.current || !inner.current) return;
      const scale = box.current.clientWidth / DESKTOP;
      setFit({ scale, height: Math.min(190, Math.max(70, inner.current.scrollHeight * scale)) });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (observer && box.current) observer.observe(box.current);
    return () => observer?.disconnect();
  }, [tpl.id, records]);
  return (
    <div ref={box} className="relative w-full overflow-hidden rounded-md bg-white ring-1 ring-[#EFEBE1]" style={{ height: fit.height }}>
      <div ref={inner} aria-hidden="true" className="pointer-events-none origin-top-left bg-white p-6 text-[#1f2937]" style={{ width: DESKTOP, transform: `scale(${fit.scale})` }}>
        <LayoutCards tpl={tpl} records={records} limit={limit} />
      </div>
    </div>
  );
}

export const DEVICES = { desktop: { label: 'Desktop', width: 1200 }, tablet: { label: 'Tablet', width: 820 }, mobile: { label: 'Mobile', width: 390 } };

/**
 * The large preview. It is drawn inside a frame of the device's real width that carries the studio's own style sheets, so the
 * template's `md:` / `lg:` rules respond exactly as they will on that screen, whatever size the studio window is.
 */
export function DevicePreview({ tpl, records, device = 'desktop' }) {
  const wrap = useRef(null);
  const frame = useRef(null);
  const [body, setBody] = useState(null);
  const [size, setSize] = useState({ scale: 1, height: 320 });
  const width = DEVICES[device].width;

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!doc) return undefined;
    doc.open(); doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>'); doc.close();
    document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => doc.head.appendChild(node.cloneNode(true)));
    doc.body.className = 'bg-white';
    setBody(doc.body);
    return () => setBody(null);
  }, []);

  useEffect(() => {
    if (!body) return undefined;
    const measure = () => {
      const available = wrap.current?.clientWidth || width;
      const scale = Math.min(1, available / width);
      setSize({ scale, height: Math.max(240, body.scrollHeight) });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(body);
    if (wrap.current) observer?.observe(wrap.current);
    return () => observer?.disconnect();
  }, [body, width, tpl.id, records, device]);

  return (
    <div ref={wrap} className="w-full overflow-hidden rounded-lg bg-white ring-1 ring-[#E2DCCF]" style={{ height: size.height * size.scale }}>
      <iframe ref={frame} title={`${tpl.name} preview`} tabIndex={-1} style={{ width, height: size.height, transform: `scale(${size.scale})`, transformOrigin: 'top left' }} className="block border-0 bg-white" />
      {body ? createPortal(<div className="px-6 py-8 text-[#1f2937]"><LayoutCards tpl={tpl} records={records} /></div>, body) : null}
    </div>
  );
}
