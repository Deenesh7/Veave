import React, { useState } from 'react';
import { muted } from './ui';

const LABEL = { changed: 'Changed', added: 'Added', removed: 'Removed', look: 'Restyled', link: 'Link', moved: 'Moved' };
const TONE = { added: 'text-[#3F5E41]', removed: 'text-[#A4493A]' };
const short = (text) => (text.length > 110 ? `${text.slice(0, 110)}…` : text);
const SHOWN = 4;

/** What a version changed in the section, under its entry in the Version history. */
export default function VersionChanges({ changes = [], notes = [] }) {
  const [all, setAll] = useState(false);
  if (!changes?.length && !notes?.length) return null;
  return (
    <div className="mt-1.5 text-[11px] leading-snug text-[#5C564B]">
      {changes.length ? (
        <ul aria-label="What changed" className="space-y-1">
          {(all ? changes : changes.slice(0, SHOWN)).map((item, index) => (
            <li key={index} className="break-words"><b className={TONE[item.kind] || ''}>{LABEL[item.kind] || 'Changed'}</b> {item.what}{item.name ? ` “${short(item.name)}”` : ''}: {item.from ? <span className={item.to ? 'line-through opacity-70' : ''}>{short(item.from)}</span> : null}{item.from && item.to ? ' → ' : ''}{item.to ? short(item.to) : null}</li>
          ))}
        </ul>
      ) : null}
      {changes.length > SHOWN ? <button type="button" onClick={() => setAll(!all)} className="mt-1 font-medium text-[#3F5E41] underline underline-offset-2">{all ? 'Show fewer' : `Show all ${changes.length} changes`}</button> : null}
      {notes?.map((note, index) => <p key={index} className={`mt-1 ${muted}`}>{note}</p>)}
    </div>
  );
}
