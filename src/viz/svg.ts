/** Serializes a scene to a standalone SVG string. All text is escaped; nothing is passed through raw. */
import type { Item, Scene } from './scene';

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const n = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(2)).toString() : '0');
const COLOR = /^#[0-9a-fA-F]{3,8}$/;
const color = (c: string | undefined) => (c && COLOR.test(c) ? c : 'none');
const PATH = /^[MLZHVCSQTAmlzhvcsqta0-9.,\s-]*$/;

function item(i: Item): string {
  switch (i.t) {
    case 'rect': {
      const r = `<rect x="${n(i.x)}" y="${n(i.y)}" width="${n(Math.max(0, i.w))}" height="${n(Math.max(0, i.h))}" fill="${color(i.fill)}"${i.opacity !== undefined ? ` fill-opacity="${n(i.opacity)}"` : ''}`;
      return i.label ? `${r}><title>${escapeXml(i.label)}</title></rect>` : `${r}/>`;
    }
    case 'line':
      return `<line x1="${n(i.x1)}" y1="${n(i.y1)}" x2="${n(i.x2)}" y2="${n(i.y2)}" stroke="${color(i.stroke)}" stroke-width="${n(i.width ?? 1)}"${i.dash ? ` stroke-dasharray="${escapeXml(i.dash)}"` : ''}/>`;
    case 'path':
      if (!PATH.test(i.d)) throw new Error('unsafe path data');
      return `<path d="${i.d}" fill="${color(i.fill)}" stroke="${color(i.stroke)}"${i.width ? ` stroke-width="${n(i.width)}"` : ''}${i.opacity !== undefined ? ` opacity="${n(i.opacity)}"` : ''} stroke-linejoin="round"/>`;
    case 'circle':
      return `<circle cx="${n(i.cx)}" cy="${n(i.cy)}" r="${n(i.r)}" fill="${color(i.fill)}"${i.opacity !== undefined ? ` fill-opacity="${n(i.opacity)}"` : ''}/>`;
    case 'text':
      return `<text x="${n(i.x)}" y="${n(i.y)}" fill="${color(i.fill)}" font-size="${n(i.size ?? 11)}"${i.anchor && i.anchor !== 'start' ? ` text-anchor="${i.anchor}"` : ''}${i.weight ? ` font-weight="${i.weight}"` : ''}>${escapeXml(i.text)}</text>`;
  }
}

export function sceneToSvg(scene: Scene): string {
  const id = `t${Math.abs(hashString(scene.title + scene.description)).toString(36)}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(scene.width)} ${n(scene.height)}" width="${n(scene.width)}" height="${n(scene.height)}" role="img" aria-labelledby="${id} ${id}d" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">`,
    `<title id="${id}">${escapeXml(scene.title)}</title>`,
    `<desc id="${id}d">${escapeXml(scene.description)}</desc>`,
    `<rect width="100%" height="100%" fill="${color(scene.background)}" rx="10"/>`,
    ...scene.items.map(item),
    '</svg>',
  ].join('\n');
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
