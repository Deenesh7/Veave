/** Draws a simple picture of a page made from what was read (for formats that have no pages of their own: text documents, sheets). */
const sharp = require('sharp');

const WIDTH = 900;
const HEIGHT = 1200;

async function drawItems(items, { title = '' } = {}) {
  let canvasModule;
  try { canvasModule = require('@napi-rs/canvas'); } catch { return null; }
  const canvas = canvasModule.createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  const margin = 50;
  let y = margin;
  const wrap = (text, font, maxWidth) => {
    ctx.font = font;
    const lines = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const word of paragraph.split(' ')) {
        const attempt = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(attempt).width > maxWidth) { lines.push(line); line = word; } else line = attempt;
      }
      lines.push(line);
    }
    return lines;
  };
  const text = (value, size, bold, color = '#222') => {
    const font = `${bold ? 'bold ' : ''}${size}px sans-serif`;
    for (const line of wrap(value, font, WIDTH - margin * 2)) { if (y > HEIGHT - margin) return; y += size * 1.35; ctx.fillStyle = color; ctx.font = font; ctx.fillText(line, margin, y); }
    y += size * 0.5;
  };
  if (title) text(title, 13, false, '#888');
  for (const item of items) {
    if (y > HEIGHT - margin) break;
    if (item.type === 'heading') text(item.text, item.level === 1 ? 30 : item.level === 2 ? 24 : 19, true);
    else if (item.type === 'table' || item.type === 'chart') {
      const rows = (item.rows || []).slice(0, 14); const cols = Math.max(...rows.map((r) => r.length), 1); const cw = (WIDTH - margin * 2) / cols;
      for (const row of rows) { if (y > HEIGHT - margin - 24) break; row.forEach((cell, c) => { ctx.strokeStyle = '#bbb'; ctx.strokeRect(margin + c * cw, y, cw, 24); ctx.fillStyle = '#222'; ctx.font = '13px sans-serif'; ctx.fillText(String(cell).slice(0, 22), margin + c * cw + 5, y + 16, cw - 8); }); y += 24; }
      y += 12;
    } else if (item.imageId) { ctx.strokeStyle = '#bbb'; ctx.strokeRect(margin, y, 240, 120); ctx.fillStyle = '#999'; ctx.font = '13px sans-serif'; ctx.fillText(`Picture${item.alt ? `: ${String(item.alt).slice(0, 28)}` : ''}`, margin + 10, y + 64); y += 136; }
    else if (item.type === 'link' || item.type === 'metadata') continue;
    else if (item.text) text(item.text, 15, false);
  }
  const png = canvas.toBuffer('image/png');
  const meta = await sharp(png).metadata();
  return { buffer: await sharp(png).jpeg({ quality: 78 }).toBuffer(), mime: 'image/jpeg', width: meta.width, height: meta.height };
}

module.exports = { drawItems };
