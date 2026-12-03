/**
 * ResponsiveImageGenerator: the sizes of one processed picture for desktop, tablet and mobile, each encoded exactly once from the processed
 * pixels (never from an earlier encoded copy), and the srcset / sizes text that delivers them.
 */
const sharp = require('sharp');

const WIDTHS = [480, 768, 1280, 1920];
const avifEnabled = (env = process.env) => String(env.IMAGE_AVIF || 'false').toLowerCase() === 'true';

/**
 * @param input { raw, info, id, basePath ('/assets/images'), sizes, format ('webp'|'avif'|'png'), quality, keepAlpha }
 * @returns {{ variants: [{ name, path, width, height, format, bytes, buffer }], main, srcset, sizes }}
 */
async function generateVariants({ raw, info, id, basePath = '/assets/images', sizes = '100vw', format = 'webp', quality = 82, keepAlpha = false, widths = WIDTHS }) {
  const encode = (width) => {
    let pipeline = sharp(raw, { raw: { width: info.width, height: info.height, channels: info.channels } });
    if (width < info.width) pipeline = pipeline.resize({ width, kernel: 'lanczos3' });
    if (format === 'avif') return pipeline.avif({ quality: Math.min(quality, 60), effort: 3 }).toBuffer({ resolveWithObject: true });
    if (format === 'jpeg') return pipeline.jpeg({ quality: Math.max(quality, 84), mozjpeg: true }).toBuffer({ resolveWithObject: true });
    if (format === 'png') return pipeline.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    return pipeline.webp({ quality, alphaQuality: 100, effort: 4, smartSubsample: true }).toBuffer({ resolveWithObject: true });
  };
  const sizesList = [...new Set([...widths.filter((width) => width < info.width * 0.95), info.width])].sort((a, b) => a - b);
  const variants = [];
  for (const width of sizesList) {
    const out = await encode(width);
    const isMain = width === info.width;
    const ext = format === 'jpeg' ? 'jpg' : format;
    const name = isMain ? `${id}.${ext}` : `${id}-${width}.${ext}`;
    variants.push({ name, path: `${basePath}/${name}`, width: out.info.width, height: out.info.height, format, bytes: out.data.length, buffer: out.data, main: isMain });
  }
  const main = variants.find((variant) => variant.main) || variants[variants.length - 1];
  return { variants, main, srcset: variants.map((variant) => `${variant.path} ${variant.width}w`).join(', '), sizes, keepAlpha };
}

module.exports = { generateVariants, WIDTHS, avifEnabled };
