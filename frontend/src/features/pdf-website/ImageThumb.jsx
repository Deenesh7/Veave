import React from 'react';
import { ImageOff } from 'lucide-react';
import useAssetUrl from './useAssetUrl';

/** One picture extracted from the PDF, with the page it came from. */
export default function ImageThumb({ projectId, image, size = 'h-20 w-20', onRemove }) {
  const { url, failed } = useAssetUrl(projectId, image?.documentId, image?.localId);
  if (!image) return null;
  return (
    <figure className="relative inline-block" title={`${image.id} · ${image.unit === 'slide' ? 'slide' : 'PDF page'} ${image.page ?? '?'} · ${image.width}×${image.height}${image.caption ? ` · ${image.caption}` : ''}`}>
      <div className={`${size} overflow-hidden rounded-lg border border-[#E2E5E8] bg-zinc-100 grid place-items-center`}>
        {url ? <img src={url} alt={image.alt || image.caption || `Picture from ${image.unit === 'slide' ? 'slide' : 'PDF page'} ${image.page}`} className="h-full w-full object-contain" /> : failed ? <ImageOff className="h-5 w-5 text-zinc-400" /> : <div className="h-4 w-4 animate-pulse rounded-full bg-zinc-300" />}
      </div>
      <figcaption className="mt-0.5 text-center text-[10px] text-zinc-500">{image.unit === 'slide' ? 'Slide' : 'PDF p.'}{image.unit === 'slide' ? ' ' : ''}{image.page ?? '?'}</figcaption>
      {onRemove && <button type="button" onClick={onRemove} aria-label={`Remove picture from page ${image.page}`} className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-zinc-900 text-[10px] text-white">×</button>}
    </figure>
  );
}
