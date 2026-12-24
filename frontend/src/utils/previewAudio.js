// The visitor's audio choice (backgroundAudio) inside a preview. The previewed page is sandboxed and cannot keep anything, so Veave keeps the
// choice for it, per project, and hands it back when the preview is built again.
const KEY = 'veave_preview_audio';
const valid = (value) => (value === 'sound' || value === 'muted' ? value : '');
const all = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };

export const savedAudioChoice = (projectId) => valid(all()[projectId]);
export function keepAudioChoice(projectId, value) {
  if (!projectId || !valid(value)) return;
  try { localStorage.setItem(KEY, JSON.stringify({ ...all(), [projectId]: value })); } catch { /* it lasts for this preview */ }
}
export const audioStartScript = (choice) => `<script>window.__veaveAudioPreference=${JSON.stringify(valid(choice))};</script>`;
const inHead = (html, script) => (html.includes('<head>') ? html.replace('<head>', () => `<head>${script}`) : script + html);
export const withAudioChoice = (html, projectId) => (html ? inHead(html, audioStartScript(savedAudioChoice(projectId))) : html);
/** A thumbnail or a sample: its videos stay muted and it asks nothing. */
export const quietPreview = (html) => (html ? inHead(html, '<script>window.__veaveAudioQuiet=true;</script>') : html);

/** Keeps the choice made in a preview frame of this window. Returns the function that stops listening. */
export function listenForAudioChoice(projectId) {
  const onMessage = (event) => {
    if (event.data?.type !== 'studio-audio' || !event.source) return;
    if (![...document.querySelectorAll('iframe')].some((frame) => frame.contentWindow === event.source)) return;
    keepAudioChoice(projectId, event.data.preference);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
