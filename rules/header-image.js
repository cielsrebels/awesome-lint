import fs from 'node:fs/promises';
import path from 'node:path';
import {Buffer} from 'node:buffer';
import {parseFragment} from 'parse5';
import {imageSize} from 'image-size';
import got from 'got';
import {lintRule} from 'unified-lint-rule';
import {visit} from 'unist-util-visit';

const badgeSources = new Set([
	'https://awesome.re/badge.svg',
	'https://awesome.re/badge-flat.svg',
	'https://awesome.re/badge-flat2.svg',
]);

const maxRemoteBytes = 5 * 1024 * 1024;

const isImageOnlyParagraph = node =>
	node.type === 'paragraph'
	&& node.children.every(child => ['image', 'imageReference', 'link', 'linkReference'].includes(child.type));

const readRemoteImage = async source => {
	const stream = got.stream(source, {
		timeout: {request: 5000},
		retry: {limit: 0},
		maxRedirects: 3,
	});
	const chunks = [];
	let bytes = 0;

	try {
		for await (const chunk of stream) {
			bytes += chunk.length;
			if (bytes > maxRemoteBytes) {
				throw new Error('Header image exceeds 5 MiB');
			}

			chunks.push(chunk);
		}
	} finally {
		stream.destroy();
	}

	return Buffer.concat(chunks);
};

const htmlImages = value => {
	const images = [];

	const walk = node => {
		if (node.tagName === 'hr') {
			return false;
		}

		if (node.tagName === 'img') {
			images.push(Object.fromEntries(node.attrs.map(({name, value}) => [name, value])));
		}

		for (const child of node.childNodes ?? []) {
			if (walk(child) === false) {
				return false;
			}
		}

		return true;
	};

	walk(parseFragment(value));
	return images;
};

const collectHeaderImages = ast => {
	const definitions = new Map();
	visit(ast, 'definition', node => {
		definitions.set(node.identifier.toLowerCase(), node.url);
	});

	const images = [];
	let sawHeading = false;

	// Header region: optional leading HTML/image paragraphs, then the first H1,
	// plus HTML/image nodes immediately after that H1 (common centered-logo layout).
	for (const node of ast.children) {
		if (node.type === 'definition') {
			continue;
		}

		if (node.type === 'heading') {
			if (sawHeading || node.depth !== 1) {
				break;
			}

			sawHeading = true;
		} else if (node.type !== 'html' && !isImageOnlyParagraph(node)) {
			break;
		}

		visit(node, child => {
			if (child.type === 'html') {
				for (const image of htmlImages(child.value)) {
					images.push({...image, node: child});
				}
			} else if (child.type === 'image' || child.type === 'imageReference') {
				const source = child.url ?? definitions.get(child.identifier.toLowerCase());
				images.push({src: source, node: child});
			}
		});
	}

	return images;
};

const parseDisplayDimension = value => {
	if (!/^\d+(?:\.\d+)?$/.test(value ?? '')) {
		return undefined;
	}

	return Number(value);
};

const checkImage = async (image, file) => {
	const source = image.src;
	if (!source || badgeSources.has(source)) {
		return;
	}

	if (/\.svg(?:[?#]|$)/i.test(source)) {
		return;
	}

	const width = parseDisplayDimension(image.width);
	const height = parseDisplayDimension(image.height);
	if (!width && !height) {
		file.message('Header raster images need an explicit display width or height to verify at least 2x resolution; otherwise use SVG', image.node);
		return;
	}

	try {
		const buffer = /^https?:\/\//i.test(source)
			? await readRemoteImage(source)
			: await fs.readFile(path.resolve(file.dirname, decodeURIComponent(source.split(/[?#]/)[0])));
		const size = imageSize(buffer);

		if ((width && size.width < (2 * width)) || (height && size.height < (2 * height))) {
			file.message('Header image must have at least 2x its displayed pixel dimensions or use SVG', image.node);
		}
	} catch {
		file.message('Could not verify header image dimensions; use a readable image with at least 2x resolution or SVG', image.node);
	}
};

const headerImageRule = lintRule('remark-lint:awesome-header-image', async (ast, file) => {
	const images = collectHeaderImages(ast);

	// Sequential checks keep remote downloads bounded when a header has many images.
	for (const image of images) {
		// eslint-disable-next-line no-await-in-loop -- intentional sequential network I/O
		await checkImage(image, file);
	}
});

export default headerImageRule;
