import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.resolve(__dirname, '../static');
const sourceSvgPath = path.join(staticDir, 'icon.svg');

const rawSvg = fs.readFileSync(sourceSvgPath, 'utf8');
const innerSvgMatch = rawSvg.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i);
if (!innerSvgMatch) {
	throw new Error(`Invalid SVG structure in ${sourceSvgPath}`);
}
const innerMarkup = innerSvgMatch[1].trim();

function buildPaddedSvg(scale) {
	const boxSize = 512 * scale;
	const offset = (512 - boxSize) / 2;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="#111111" />
  <g transform="translate(${offset} ${offset}) scale(${scale})">
    ${innerMarkup}
  </g>
</svg>`;
}

function renderPng(svgSource, size, outFile) {
	const resvg = new Resvg(svgSource, {
		fitTo: { mode: 'width', value: size },
		background: '#111111'
	});
	const rendered = resvg.render();
	const pngBuffer = rendered.asPng();
	fs.writeFileSync(path.join(staticDir, outFile), pngBuffer);
	console.log(`Generated ${outFile} (${rendered.width}x${rendered.height}, ${pngBuffer.length} bytes)`);
}

// 1. Standard "any" icons + crisp 32x32 PNG favicon from exact icon.svg
renderPng(rawSvg, 32, 'favicon-32x32.png');
renderPng(rawSvg, 192, 'icon-192.png');
renderPng(rawSvg, 512, 'icon-512.png');

// 2. Maskable icons: exact icon.svg centered inside Android's 80% circular safe zone (9/16 = 0.5625)
const maskableSvg = buildPaddedSvg(0.5625);
renderPng(maskableSvg, 192, 'icon-maskable-192.png');
renderPng(maskableSvg, 512, 'icon-maskable-512.png');

// 3. iOS Apple Touch Icon (180x180 opaque #111111 with clean squircle-safe padding)
const appleSvg = buildPaddedSvg(0.78125);
renderPng(appleSvg, 180, 'apple-touch-icon.png');

