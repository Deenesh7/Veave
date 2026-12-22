// The editing window's draft -> the one list of changes the server saves. Pure: the same input always gives the same list, and a change
// that cannot be placed is returned (never dropped) so Save can refuse to claim it saved everything.

/**
 * @param {object} p
 * @param {{ items: object[], at: number, savedAt: number }} p.log   every style / attribute change made in the window, in order, with undo position
 * @param {Map|object}  p.refs      elementId -> where the element is written in the code
 * @param {function}    p.toCode    a picture address as the preview shows it -> the address written to the code
 * Returns the ops array; `ops.unplaced` lists the changes whose element has no place in the code.
 */
export function foldDraft({ log, refs, toCode = (value) => value, elementLinks = [], queuedMoves = [], deletes = [], inserts = [] }) {
  const refOf = (id) => (typeof refs.get === 'function' ? refs.get(id) : refs[id]);
  // One entry per element and property: the value it has now compared with the value that is already in the source.
  const props = new Map();
  log.items.forEach((item, index) => {
    // A text step is saved from the frame's report of the texts (it is in the list only for undo and redo).
    if (item.kind === 'text') return;
    const key = `${item.elementId}|${item.kind}|${item.name}|${item.bp || ''}`;
    // A screen-size override may already exist in the source (the frame cannot know it), so its starting value is "unknown", never "empty".
    const entry = props.get(key) || { elementId: item.elementId, kind: item.kind, name: item.name, bp: item.bp || null, original: item.bp && item.bp !== 'base' ? undefined : (item.prev ?? ''), saved: null, now: null };
    if (index < log.savedAt) entry.saved = item.next;
    if (index < log.at) entry.now = item.next;
    props.set(key, entry);
  });
  const perElement = new Map();
  props.forEach((entry) => {
    const saved = entry.saved ?? entry.original;
    const now = entry.now ?? entry.original;
    if (saved === now) return;
    const slot = `${entry.elementId}|${entry.bp || ''}`;
    const bucket = perElement.get(slot) || { elementId: entry.elementId, bp: entry.bp, styles: {}, attrs: {}, from: {} };
    const value = now === '' || now === undefined ? null
      : entry.kind !== 'style' && (entry.name === 'src' || entry.name === 'srcset' || entry.name === 'srcSet') ? toCode(now)
        // A background picture: the address inside url(...) is the one the preview shows; the code names the library file.
        : entry.kind === 'style' && entry.name === 'backgroundImage' ? String(now).replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (all, quote, address) => `url("${toCode(address)}")`)
          : now;
    (entry.kind === 'style' ? bucket.styles : bucket.attrs)[entry.kind !== 'style' && entry.name === 'srcset' ? 'srcSet' : entry.name] = value;
    if (entry.kind !== 'style' && (entry.name === 'src' || entry.name === 'srcset') && entry.original) bucket.from[entry.name === 'srcset' ? 'srcSet' : entry.name] = entry.original;
    perElement.set(slot, bucket);
  });
  const ops = [];
  const unplaced = [];
  perElement.forEach((bucket) => {
    const ref = refOf(bucket.elementId);
    if (!ref) { unplaced.push({ elementId: bucket.elementId, what: [...Object.keys(bucket.styles), ...Object.keys(bucket.attrs)].join(', ') }); return; }
    if (Object.keys(bucket.styles).length) ops.push({ op: 'style', ref, styles: bucket.styles, ...(bucket.bp === 'base' ? { managed: true, breakpoint: 'desktop' } : bucket.bp ? { breakpoint: bucket.bp } : {}) });
    if (Object.keys(bucket.attrs).length) ops.push({ op: 'attr', ref, attrs: bucket.attrs, ...(Object.keys(bucket.from).length ? { from: bucket.from } : {}) });
  });
  elementLinks.forEach((item) => ops.push({ op: 'link', ref: item.ref, url: item.url, newTab: item.newTab }));
  queuedMoves.forEach((item) => ops.push({ op: item.op, ref: item.ref, anchor: item.anchor, placement: item.placement, ...(item.op === 'moveTo' ? { container: item.container } : {}) }));
  // Deleted elements go last, the later ones of a repeated list first, so each one still points at the right item.
  [...deletes].sort((x, y) => (y.ref.repeatIndex ?? 0) - (x.ref.repeatIndex ?? 0)).forEach((item) => ops.push({ op: 'delete', ref: item.ref }));
  // Added texts and pictures are written last, in the order they were added.
  inserts.forEach((item) => ops.push({ op: 'insert', ref: item.ref, kind: item.kind, text: item.text, src: item.src, alt: item.alt, placement: item.placement, compact: item.compact, style: item.style && Object.keys(item.style).length ? item.style : undefined }));
  Object.defineProperty(ops, 'unplaced', { value: unplaced, enumerable: false });
  return ops;
}

/** Appends one reported change to the log (the same property of the same element within 1.2 s is one change, e.g. a slider being dragged). */
export function appendChange({ items, at, savedAt }, data, { bp = null, now = Date.now() } = {}) {
  const base = items.slice(0, at);
  const name = data.property || data.attr;
  const key = `${data.elementId}|${data.kind}|${name}|${bp || ''}`;
  const last = base[base.length - 1];
  if (last && last.key === key && !data.drag && !last.group && now - last.time < 1200) {
    base[base.length - 1] = { ...last, next: data.next, time: now };
    return { items: base, at: base.length, savedAt: Math.min(savedAt, base.length - 1) };
  }
  const next = [...base, { key, kind: data.kind, elementId: data.elementId, name, prev: data.prev, next: data.next, time: now, group: data.drag || null, bp }];
  return { items: next, at: next.length, savedAt: Math.min(savedAt, base.length) };
}

/**
 * Tracks what the owner started and that has not reached the draft yet: a picture being loaded before it is applied, a change posted to the
 * preview that has not been reported back, an upload. Save calls settle() first, so it never runs ahead of a change that was already made.
 */
export function createTracker({ giveUpMs = 2500, maxWaitMs = 120000, pollMs = 25, extraBusy = () => false } = {}) {
  let frame = [];
  let asyncCount = 0;
  const pending = () => asyncCount > 0 || frame.some((entry) => !entry.done) || Boolean(extraBusy());
  return {
    /** A change was posted to the preview: running until the preview reports it (ack) or gives up. */
    expectFrame() {
      const entry = { done: false };
      entry.timer = setTimeout(() => { entry.done = true; }, giveUpMs);
      frame.push(entry);
    },
    ack() { const open = frame.find((entry) => !entry.done); if (open) { open.done = true; clearTimeout(open.timer); } },
    async trackAsync(task) { asyncCount += 1; try { return await task(); } finally { asyncCount -= 1; } },
    pending,
    async settle() {
      const started = Date.now();
      for (;;) {
        frame = frame.filter((entry) => !entry.done);
        if (!pending() || Date.now() - started > maxWaitMs) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
      // Let the draft state of the last change commit before it is read.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
}
