#!/usr/bin/env node
// Guard the UI token boundary.
//
// Values live in src/web/tokens.css. Component/screen CSS may only consume
// them: a raw border-radius, colour, spacing or control size literal is how
// the old ad-hoc pile came back. Transparent/currentColor, 0/50%, negative
// optical margins (for overlap/alignment) and functional geometry (panel
// widths, canvas/ruler coordinates, tall card tiles >= 64px) are structural,
// not scale values.
// Motion declarations must also use the motion/ease tokens and stay on
// transform/opacity/colour properties (never layout or blur).
import { readFileSync } from 'node:fs';

const FILES = ['src/web/base.css', 'src/web/components.css', 'src/web/screens.css'];
const errors = [];
const ALLOWED_TRANSITION = new Set(['background', 'background-color', 'color', 'opacity', 'transform', 'border-color', 'fill', 'stroke']);
const FORBIDDEN_MOTION = /(?:^|[^a-z-])(width|height|top|left|right|bottom|margin|padding|filter|backdrop-filter|box-shadow|font-size)(?:$|[^a-z-])/;
const SPACING_PROP = /^(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end))?$/;
const CONTROL_SCALE = new Set([24, 28, 32, 36, 40, 44, 48, 52, 56]);
const ICON_SCALE = new Set([14, 16, 18, 20, 24]);
const INTERACTIVE_SELECTOR = /\b(?:button|input|select|textarea)\b|\.(?:icon|icon-btn|icon-action|tbtn|tool)(?![-\w])|\[role=/;

function blankComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
}

function lineAt(css, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (css.charCodeAt(i) === 10) line += 1;
  return line;
}

for (const file of FILES) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const css = lines.join('\n');
  for (const block of css.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?)\}\s*\}/g)) {
    for (const decl of block[1].matchAll(/([a-z-]+)\s*:/g)) {
      if (!['opacity', 'transform'].includes(decl[1])) {
        errors.push(`${file}: @keyframes may only animate opacity/transform (found ${decl[1]})`);
      }
    }
  }
  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    const transition = /(?:^|[;\s{])transition:\s*([^;]+);/.exec(line);
    if (transition) {
      const value = transition[1].trim().replace(/\s*!important$/, '');
      if (value !== 'none') {
        for (const part of value.split(',')) {
          const trimmed = part.trim();
          const property = trimmed.split(/\s+/)[0];
          if (!ALLOWED_TRANSITION.has(property)) {
            errors.push(`${where}: transition animates disallowed property (${property})`);
          }
          if (!/var\(--motion-[\w-]+\)/.test(trimmed) || !/var\(--ease-[\w-]+\)/.test(trimmed)) {
            errors.push(`${where}: transition must use motion/ease tokens (${trimmed})`);
          }
          if (FORBIDDEN_MOTION.test(trimmed)) {
            errors.push(`${where}: transition uses layout/blur property (${trimmed})`);
          }
        }
      }
    }
    const animation = /(?:^|[;\s{])animation:\s*([^;]+);/.exec(line);
    if (animation) {
      const value = animation[1].trim().replace(/\s*!important$/, '');
      if (value !== 'none' && (!/var\(--motion-[\w-]+\)/.test(value) || !/var\(--ease-[\w-]+\)/.test(value))) {
        errors.push(`${where}: animation must use motion/ease tokens (${value})`);
      }
    }
    if (/^\s*transition-(duration|delay):/.test(line) && !line.includes('.01ms') && !line.includes('0ms')) {
      errors.push(`${where}: transition duration/delay literal outside reduced-motion guard (${line.trim()})`);
    }
    const radius = /border-radius:\s*([^;]+)/.exec(line);
    if (radius) {
      const value = radius[1].trim().replace(/\s*!important$/, "");
      if (!/^var\(--radius-[\w-]+\)$/.test(value) && value !== "0" && value !== "50%") {
        errors.push(`${where}: raw border-radius (${value})`);
      }
    }
    const hex = /#[0-9a-fA-F]{3,8}\b/.exec(line);
    if (hex) errors.push(`${where}: raw colour (${hex[0]})`);
    const rgb = /\brgba?\(/.exec(line);
    if (rgb) errors.push(`${where}: raw colour (${rgb[0]})`);
    const fontShorthand = /(?:^|[;\s{])font\s*:\s*([^;]+);/.exec(line);
    if (fontShorthand) {
      const value = fontShorthand[1].trim().replace(/\s*!important$/, '');
      if (value !== 'inherit') errors.push(`${where}: raw font shorthand (${value})`);
    }
    const fontSize = /font-size:\s*([^;]+)/.exec(line);
    if (fontSize) {
      const value = fontSize[1].trim().replace(/\s*!important$/, "");
      if (!/^var\(--font-[\w-]+\)$/.test(value)) {
        errors.push(`${where}: raw font-size (${value})`);
      }
    }
    const fontWeight = /font-weight:\s*([^;]+)/.exec(line);
    if (fontWeight) {
      const value = fontWeight[1].trim().replace(/\s*!important$/, "");
      if (value !== "inherit" && !/^var\(--weight-[\w-]+\)$/.test(value)) {
        errors.push(`${where}: raw font-weight (${value})`);
      }
    }
    const lineHeight = /line-height:\s*([^;]+)/.exec(line);
    if (lineHeight) {
      const value = lineHeight[1].trim().replace(/\s*!important$/, "");
      if (!/^var\(--leading-[\w-]+\)$/.test(value)) {
        errors.push(`${where}: raw line-height (${value})`);
      }
    }
    const letterSpacing = /letter-spacing:\s*([^;]+)/.exec(line);
    if (letterSpacing) {
      const value = letterSpacing[1].trim().replace(/\s*!important$/, "");
      if (value !== "0" && !/^var\(--tracking-[\w-]+\)$/.test(value)) {
        errors.push(`${where}: raw letter-spacing (${value})`);
      }
    }
    for (const match of line.matchAll(/(?:^|[;\s{])((?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end))?):\s*([^;]+);/g)) {
      const property = match[1];
      if (!SPACING_PROP.test(property)) continue;
      let value = match[2].trim().replace(/\s*!important$/, '');
      // Negative margins are optical overlaps; their magnitude is not spacing rhythm.
      if (property.startsWith('margin')) value = value.replace(/-\d+(?:\.\d+)?px/g, '');
      const raw = /(?<![-\w.])(?:[1-9]\d*(?:\.\d+)?)px/.exec(value);
      if (raw) errors.push(`${where}: raw spacing (${property}: ${match[2].trim()})`);
    }
  });

  // Fixed control and icon sizes are checked per rule so functional layout geometry
  // (panel widths, canvas/ruler metrics, tall theme cards) stays allowed.
  const clean = blankComments(css);
  for (const block of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = block[1].trim().replace(/\s+/g, ' ');
    if (!selector || selector.startsWith('@')) continue;
    const isPseudo = /::?(?:before|after)\b/.test(selector);
    const interactive = !isPseudo && INTERACTIVE_SELECTOR.test(selector);
    const isSvg = /\bsvg\b/.test(selector);
    if (!interactive && !isSvg) continue;
    const bodyStart = block.index + block[1].length + 1;
    for (const decl of block[2].matchAll(/(^|[;\s{])((?:min-|max-)?(?:width|height)):[ \t]*(\d+(?:\.\d+)?)px(?:[ \t]*!important)?;/g)) {
      const property = decl[2];
      const value = Number(decl[3]);
      const where = `${file}:${lineAt(clean, bodyStart + decl.index)}`;
      if (interactive) {
        if ((property === 'height' || property === 'min-height') && value < 64) {
          errors.push(`${where}: raw control height (${property}: ${value}px); use --control-*`);
        } else if (/^(?:width|min-width|max-width|height)$/.test(property) && CONTROL_SCALE.has(value)) {
          errors.push(`${where}: raw fixed control size (${property}: ${value}px); use --control-*`);
        }
      }
      if (isSvg && ICON_SCALE.has(value)) {
        errors.push(`${where}: raw icon size (${property}: ${value}px); use --icon-*`);
      }
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`ui-raw: ${error}`);
  process.exit(1);
}
console.log('ui-raw ok (radii/colours/type/spacing/control/icon from tokens.css; motion uses tokens on transform/opacity/colour)');