import { SaxesParser } from 'saxes';
import type { ViewBox } from '../shared/model.js';
import { parseViewBox } from './manifest.js';

export const MAX_SVG_BYTES = 256 * 1024;
const namespace = 'http://www.w3.org/2000/svg';
const elements = new Set((
  'svg g defs path rect circle ellipse line polyline polygon linearGradient radialGradient stop ' +
  'clipPath mask title desc text tspan'
).split(' '));
const attributes = new Set((
  'id viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry fx fy fr width height d points ' +
  'transform fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin ' +
  'stroke-miterlimit stroke-opacity stroke-dasharray stroke-dashoffset opacity vector-effect ' +
  'color stop-color stop-opacity offset gradientUnits gradientTransform spreadMethod ' +
  'clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits text-anchor dominant-baseline ' +
  'font-size font-weight font-style dx dy rotate textLength lengthAdjust'
).split(' '));
const paint = /^(?:[a-z]+|#[\da-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([\d.,%+\s/-]+\))$/i;
const fragment = /^url\(#[A-Za-z_][\w.-]*\)$/;

const escape = (value: string) => value.replace(/[&<">]/g, character => {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '"': '&quot;', '>': '&gt;' };
  return entities[character];
});

export function validateSvg(bytes: Buffer, viewBox: ViewBox): string {
  if (bytes.length > MAX_SVG_BYTES) throw new Error('SVG trop volumineux (256 Kio maximum).');

  const output: string[] = [];
  const stack: string[] = [];
  let count = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => { throw new Error('XML SVG mal formé ou incomplet.'); });
  parser.on('doctype', () => { throw new Error('Les déclarations DOCTYPE sont interdites.'); });
  parser.on('processinginstruction', () => { throw new Error('Instruction XML interdite.'); });
  parser.on('xmldecl', declaration => {
    if (declaration.encoding && declaration.encoding.toLowerCase() !== 'utf-8') {
      throw new Error('Le SVG doit être encodé en UTF-8.');
    }
  });
  parser.on('opentag', tag => {
    if (++count > 4000 || stack.length >= 48) throw new Error('SVG trop complexe.');
    const root = stack.length === 0;
    if (tag.uri !== namespace || tag.prefix || !elements.has(tag.local) || (root && tag.local !== 'svg')) {
      throw new Error('Le SVG contient un élément non pris en charge.');
    }
    if (root) {
      const box = parseViewBox(tag.attributes.viewBox?.value ?? '');
      if (!box.every((coordinate, index) => coordinate === viewBox[index])) {
        throw new Error('Le viewBox du SVG diffère du référentiel du challenge.');
      }
    }
    stack.push(tag.local);
    output.push('<', tag.local);
    if (root) output.push(' xmlns="', namespace, '"');
    for (const attr of Object.values(tag.attributes)) {
      if (attr.name === 'xmlns' && attr.value === namespace) continue;
      if (attr.uri || !attributes.has(attr.name)) throw new Error('Le SVG contient un attribut interdit.');
      const value = attr.value.trim();
      if (['fill', 'stroke', 'color', 'stop-color'].includes(attr.name) &&
          !paint.test(value) && !fragment.test(value)) {
        throw new Error('La peinture SVG doit utiliser une couleur ou une référence locale.');
      }
      if (['clip-path', 'mask'].includes(attr.name) && value !== 'none' && !fragment.test(value)) {
        throw new Error('Le SVG doit utiliser des références locales.');
      }
      if (root && ['width', 'height', 'preserveAspectRatio', 'viewBox'].includes(attr.name)) continue;
      output.push(' ', attr.name, '="', escape(attr.value), '"');
    }
    if (root) output.push(' viewBox="', viewBox.join(' '), '"');
    output.push('>');
  });
  parser.on('closetag', () => { output.push('</', stack.pop()!, '>'); });
  const writeText = (value: string) => {
    if (['title', 'desc', 'text', 'tspan'].includes(stack.at(-1) ?? '')) {
      output.push(escape(value));
    } else if (value.trim()) {
      throw new Error('Le SVG contient du texte hors d’un élément de texte.');
    }
  };
  parser.on('text', writeText);
  parser.on('cdata', writeText);
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Le SVG doit être encodé en UTF-8.');
  }
  parser.write(xml).close();
  return output.join('');
}
