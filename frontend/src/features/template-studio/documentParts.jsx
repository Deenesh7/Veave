import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, ChevronDown, ChevronRight, ChevronLeft, Check, FileText, Presentation, AlertTriangle, Sparkles, RotateCcw, Trash2, ExternalLink, ListChecks, Loader2, Globe, Link2, Sigma, Table2 } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { Spinner, ink, muted, line } from './ui';
import { formatBytes } from './imageUtils';

// The steps of reading a document, in order (the server reports which one it is on).
const STEPS = [
  ['uploading', 'Uploading document'],
  ['fetching', 'Fetching the address'],
  ['reading', 'Reading pages and slides'],
  ['extracting-text', 'Extracting text'],
  ['extracting-images', 'Extracting images'],
  ['processing-tables', 'Processing tables and charts'],
  ['understanding', 'Recognising text and understanding the content']
];
const FILTERS = [
  ['all', 'Everything'], ['text', 'Text'], ['images', 'Images and diagrams'], ['tables', 'Tables and charts'], ['stats', 'Numbers'], ['links', 'URLs and links'], ['review', 'Needs review']
];
const TYPE_LABEL = { link: 'Link', equation: 'Formula', heading: 'Heading', paragraph: 'Paragraph', list: 'List', table: 'Table', image: 'Image', chart: 'Chart', diagram: 'Diagram', stat: 'Number', caption: 'Caption', note: 'Speaker notes', metadata: 'Header / footer', quote: 'Quote' };
const matchesFilter = (item, filter) => {
  if (filter === 'all') return true;
  if (filter === 'review') return (item.flags || []).includes('needs-review');
  if (filter === 'images') return Boolean(item.imageId) || item.type === 'diagram';
  if (filter === 'tables') return item.type === 'table' || item.type === 'chart';
  if (filter === 'stats') return item.type === 'stat';
  if (filter === 'links') return item.type === 'link' || Boolean(item.links?.length);
  return ['heading', 'paragraph', 'list', 'caption', 'quote', 'note'].includes(item.type);
};
// What "select all relevant content" takes: real content, not headers/footers, speaker notes, repeated logos or a page scan duplicated by its text.
const isRelevant = (item) => !['metadata', 'note'].includes(item.type) && !(item.type === 'link' && item.linkSource === 'hyperlink' && !item.documentId && item.region === 'nav') && !item.repeatedOn && !(item.flags || []).includes('full-page-scan') && !(item.flags || []).includes('needs-review');

const unitWord = (kind) => (kind === 'slide' ? 'Slide' : kind === 'sheet' ? 'Sheet' : 'Page');
const unitLetter = (kind) => (kind === 'slide' ? 'S' : kind === 'sheet' ? 'T' : 'P');
const assetCache = new Map();
function useDocAsset(siteId, docId, key) {
  const cacheKey = `${docId}:${key}`;
  const [src, setSrc] = useState(assetCache.get(cacheKey) || '');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!key || !docId) return undefined;
    if (assetCache.has(cacheKey)) { setSrc(assetCache.get(cacheKey)); return undefined; }
    let cancelled = false;
    setSrc(''); setFailed(false);
    templateSiteService.getDocumentAsset(siteId, docId, key)
      .then((res) => { const url = URL.createObjectURL(res.data); assetCache.set(cacheKey, url); if (!cancelled) setSrc(url); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [siteId, docId, key, cacheKey]);
  return { src, failed };
}
const releaseAssets = (docId) => { for (const [key, url] of [...assetCache.entries()]) if (key.startsWith(`${docId}:`)) { URL.revokeObjectURL(url); assetCache.delete(key); } };

function Picture({ siteId, docId, imageId, alt, className = '' }) {
  const { src, failed } = useDocAsset(siteId, docId, imageId);
  if (failed) return <span className={`flex h-20 items-center justify-center rounded border ${line} text-[11px] ${muted}`}>Picture unavailable</span>;
  return src ? <img src={src} alt={alt || ''} className={className} draggable={false} /> : <span className={`flex h-20 items-center justify-center rounded border ${line} bg-[#F3EFE5]`}><Spinner className="h-4 w-4 text-[#5E7B5F]" /></span>;
}

function DataTable({ rows, header = true }) {
  if (!Array.isArray(rows) || !rows.length) return null;
  return (
    <div className="max-w-full overflow-x-auto">
      <table className={`min-w-[12rem] border-collapse text-[12px] ${ink}`}>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>{(Array.isArray(row) ? row : []).map((cell, c) => (r === 0 && header
              ? <th key={c} className={`border ${line} bg-[#EFEBE1] px-2 py-1 text-left font-semibold`}>{cell}</th>
              : <td key={c} className={`border ${line} px-2 py-1`}>{cell}</td>))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ItemBody({ item, siteId, docId }) {
  if (item.imageId) {
    return (
      <div className="space-y-1.5">
        <Picture siteId={siteId} docId={docId} imageId={item.imageId} alt={item.alt} className={`max-h-44 max-w-full rounded border ${line} bg-white object-contain`} />
        {item.title ? <p className={`text-xs font-medium ${ink}`}>{item.title}</p> : null}
        {item.caption ? <p className={`text-xs ${ink}`}><span className={muted}>Caption in the document: </span>{item.caption}</p> : null}
        {item.alt ? <p className={`text-[11px] ${muted}`}>Alt text{(item.flags || []).includes('ai-described') && !item.alt ? '' : ''}: {item.alt}</p> : null}
        {item.description ? <p className={`text-[11px] ${muted}`}>AI description of the picture: {item.description}</p> : null}
        {item.rows?.length ? <DataTable rows={item.rows} /> : null}
      </div>
    );
  }
  if (item.type === 'link') return <p className={`break-all text-xs ${ink}`}><Link2 className="mr-1 inline h-3 w-3 text-[#5E7B5F]" />{item.text && item.text !== item.url ? <span className="font-medium">{item.text} </span> : null}<span className={muted}>{item.url}</span>{item.linkSource === 'text' ? <span className={`ml-1 text-[10px] ${muted}`}>(written out in the text)</span> : null}{item.documentId ? <span className="ml-1 rounded bg-[#E8F0E8] px-1 text-[10px] text-[#3F5E41]">read as a document</span> : null}</p>;
  if (item.type === 'equation') return <p className={`font-mono text-xs ${ink}`}><Sigma className="mr-1 inline h-3 w-3 text-[#5E7B5F]" />{item.formula || item.text}</p>;
  if (item.type === 'heading') return <p className={`font-serif ${item.level === 1 ? 'text-base' : 'text-sm'} font-semibold ${ink}`}>{item.text}</p>;
  if (item.type === 'stat') return <p className={ink}><span className="font-serif text-lg font-semibold text-[#3F5E41]">{item.value}</span> <span className="text-xs">{item.label}</span></p>;
  if (item.type === 'table') return <div className="space-y-1">{item.spansPages ? <p className={`text-[11px] ${muted}`}><Table2 className="mr-1 inline h-3 w-3" />One table over pages {item.spansPages.join(', ')}: this row set is the whole table ({item.mergedRows.length} rows).</p> : null}{item.continuesFrom ? <p className={`text-[11px] ${muted}`}>Continues the table before it{item.repeatsHeader ? ' (the heading row is repeated here)' : ''}. Select the first part to take the whole table.</p> : null}{item.caption ? <p className={`text-xs font-medium ${ink}`}>{item.caption}</p> : null}<DataTable rows={item.mergedRows || item.rows} header={item.headerRow !== false} /></div>;
  if (item.type === 'chart') return <div className="space-y-1">{item.title ? <p className={`text-xs font-medium ${ink}`}>{item.title}{item.chartKind ? <span className={`font-normal ${muted}`}> · {item.chartKind} chart</span> : null}</p> : null}<DataTable rows={item.rows} /></div>;
  if (item.listItems?.length) return <ul className={`list-disc space-y-0.5 pl-4 text-xs ${ink}`}>{item.listItems.map((value, i) => <li key={i} style={{ marginLeft: (item.levels?.[i] || 0) * 14 }}>{value}</li>)}</ul>;
  if (item.type === 'metadata') return <p className={`text-[11px] ${muted}`}>{item.kind}: {item.text}{item.repeatedOn ? ` (on ${item.repeatedOn} pages)` : ''}</p>;
  return <p className={`whitespace-pre-line text-xs leading-relaxed ${item.type === 'note' ? `italic ${muted}` : ink}`}>{item.text}</p>;
}

function Row({ item, page, selected, onToggle, siteId, docId }) {
  const review = (item.flags || []).includes('needs-review');
  return (
    <li className={`flex gap-2 rounded-md border px-2 py-1.5 transition ${selected ? 'border-[#5E7B5F] bg-[#EEF4EE]' : `${line} bg-white`}`}>
      <input type="checkbox" checked={selected} onChange={onToggle} aria-label={`Select ${TYPE_LABEL[item.type] || 'item'} on ${page.kind} ${page.number}`} className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[#5E7B5F]" />
      <div className="min-w-0 flex-1">
        <div className="mb-0.5 flex flex-wrap items-center gap-1">
          <span className="rounded bg-[#EFEBE1] px-1 py-px font-mono text-[10px] font-semibold text-[#5E7B5F]">{unitLetter(page.kind)}{page.number}</span>
          <span className={`text-[10px] font-medium uppercase tracking-wider ${muted}`}>{TYPE_LABEL[item.type] || item.type}</span>
          {item.repeatedOn ? <span className="rounded bg-[#F3EFE5] px-1 text-[10px] text-[#5C564B]">repeated on {item.repeatedOn} pages</span> : null}
          {(item.flags || []).includes('read-from-picture') ? <span className="rounded bg-[#F3EFE5] px-1 text-[10px] text-[#5C564B]">read from the page picture</span> : null}
          {(item.flags || []).includes('full-page-scan') ? <span className="rounded bg-[#F3EFE5] px-1 text-[10px] text-[#5C564B]">whole-page scan</span> : null}
          {item.method === 'ocr' || item.method === 'vision' ? <span className="rounded bg-[#F3EFE5] px-1 text-[10px] text-[#5C564B]" title={`Text recognised by ${item.engine || 'OCR'}`}>OCR{typeof item.confidence === 'number' ? ` ${Math.round(item.confidence * 100)}%` : ''}</span> : null}
          {(item.flags || []).includes('text-in-picture') ? <span className="rounded bg-[#F3EFE5] px-1 text-[10px] text-[#5C564B]">text in a picture</span> : null}
          {review ? <span className="inline-flex items-center gap-0.5 rounded bg-[#FBEFD9] px-1 text-[10px] font-medium text-[#8A5A12]"><AlertTriangle className="h-2.5 w-2.5" />Needs review</span> : null}
        </div>
        <ItemBody item={item} siteId={siteId} docId={docId} />
        {item.provenance ? <p className={`mt-1 text-[10px] ${muted}`} title={JSON.stringify(item.provenance.position || {})}>{unitWord(page.kind)} {page.number}{item.provenance.position ? ` · position ${item.provenance.position.bbox.map((v) => Math.round(v * 100)).join(', ')} %` : ''} · {item.engine || item.provenance.engine} · {item.method || item.provenance.method}{item.sourceUrl ? ` · ${item.sourceUrl}` : ''}</p> : null}
        {review && item.reviewNote ? <p className="mt-1 text-[11px] text-[#8A5A12]">{item.reviewNote}</p> : null}
      </div>
    </li>
  );
}

function Thumb({ siteId, docId, page, active, load, count, onClick }) {
  const { src } = useDocAsset(siteId, docId, load && page.hasPreview ? `thumb-${page.number}` : '');
  return (
    <button type="button" onClick={onClick} aria-label={`Go to ${page.kind} ${page.number}${count ? `, ${count} selected` : ''}`} aria-current={active ? 'true' : undefined} className={`relative h-14 w-20 shrink-0 overflow-hidden rounded border bg-white ${active ? 'border-2 border-[#5E7B5F]' : line}`}>
      {src ? <img src={src} alt="" className="h-full w-full object-cover object-top" draggable={false} /> : <span className={`flex h-full w-full items-center justify-center text-[10px] ${muted}`}>{page.number}</span>}
      <span className="absolute bottom-0 left-0 rounded-tr bg-black/55 px-1 text-[10px] text-white">{page.number}</span>
      {count ? <span className="absolute right-0 top-0 rounded-bl bg-[#5E7B5F] px-1 text-[10px] font-medium text-white">{count}</span> : null}
    </button>
  );
}

function PagePreview({ siteId, docId, page }) {
  const { src, failed } = useDocAsset(siteId, docId, page?.hasPreview ? `page-${page.number}` : '');
  if (!page) return null;
  if (!page.hasPreview || failed) return <div className={`flex h-64 items-center justify-center rounded-md border ${line} bg-white px-4 text-center text-xs ${muted}`}>No preview of this {page.kind} is available.</div>;
  return src ? <img src={src} alt={`${unitWord(page.kind)} ${page.number} of the original document`} className={`w-full rounded-md border ${line} bg-white shadow-sm`} draggable={false} /> : <div className={`flex h-64 items-center justify-center rounded-md border ${line} bg-white`}><Spinner className="h-5 w-5 text-[#5E7B5F]" /></div>;
}


export { STEPS, FILTERS, TYPE_LABEL, matchesFilter, isRelevant, unitWord, unitLetter, useDocAsset, releaseAssets, Picture, DataTable, ItemBody, Row, Thumb, PagePreview };
