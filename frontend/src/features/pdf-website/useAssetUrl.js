import { useEffect, useState } from 'react';
import { documentProjectService } from '../../services/documentProjectService';

const cache = new Map();

/** A picture of a project (an extracted image or a page of the PDF) as an object URL; the request carries the sign-in token. */
export default function useAssetUrl(projectId, docId, key) {
  const id = projectId && docId && key ? `${projectId}/${docId}/${key}` : null;
  const [url, setUrl] = useState(id ? cache.get(id) || '' : '');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!id) return undefined;
    if (cache.has(id)) { setUrl(cache.get(id)); return undefined; }
    let alive = true;
    documentProjectService.assetBlob(projectId, docId, key).then((blob) => { const object = URL.createObjectURL(blob); cache.set(id, object); if (alive) setUrl(object); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [id, projectId, docId, key]);
  return { url, failed };
}
