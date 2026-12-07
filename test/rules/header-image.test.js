import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Buffer} from 'node:buffer';
import http from 'node:http';
import {once} from 'node:events';
import {remark} from 'remark';
import remarkLint from 'remark-lint';
import headerImageRule from '../../rules/header-image.js';

const lint = async (source, directory) => {
	const file = await remark()
		.use(remarkLint)
		.use(headerImageRule)
		.process({value: source, path: path.join(directory, 'readme.md')});
	return file.messages;
};

describe('rules › header-image', () => {
	it('allows no image, SVG layouts, badge, and ignores body images', async () => {
		await Promise.all([
			'# Awesome\n',
			'<img src="logo.svg">\n\n# Awesome\n',
			'<div><img src="logo.svg"><hr><img src="sponsor.png"></div>\n\n# Awesome\n',
			'# Awesome\n\n<img src="logo.svg?version=2">\n',
			'# Awesome <img src="logo.svg">\n',
			'# Awesome\n\n![Awesome](https://awesome.re/badge.svg)\n',
			'# Awesome\n\nDescription.\n\n<img src="body.png">\n',
			'# Awesome\n\n## Contents\n\n<img src="body.png">\n',
		].map(async source => {
			const messages = await lint(source, os.tmpdir());
			assert.equal(messages.length, 0, source);
		}));
	});

	it('reports unscaled raster images in each header layout, including after H1', async () => {
		await Promise.all([
			'<img src="logo.png">\n\n# Awesome\n',
			'# Awesome\n\n<img src="logo.png">\n',
			'# Awesome <img src="logo.png">\n',
			'# Awesome\n\n![Logo](logo@2x.png)\n',
			'# Awesome\n\n![Logo][logo]\n\n[logo]: logo.png\n',
		].map(async source => {
			const messages = await lint(source, os.tmpdir());
			assert.equal(messages.length, 1, source);
			assert.equal(messages[0].ruleId, 'awesome-header-image');
			assert.match(messages[0].message, /explicit display/);
		}));
	});

	it('checks real dimensions rather than trusting an @2x name', async t => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'awesome-header-'));
		t.after(() => fs.rm(directory, {recursive: true, force: true}));
		// A real 1x1 GIF, independent of the deliberately misleading filename.
		await fs.writeFile(path.join(directory, 'logo@2x.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
		const valid = await lint('# Awesome\n\n<img src="logo@2x.gif" width="0.5">\n', directory);
		const low = await lint('# Awesome\n\n<img src="logo@2x.gif" width="1">\n', directory);
		const tall = await lint('# Awesome\n\n<img src="logo@2x.gif" width="0.5" height="1">\n', directory);
		const missing = await lint('# Awesome\n\n<img src="missing.png" width="1">\n', directory);
		assert.equal(valid.length, 0);
		assert.match(low[0].message, /at least 2x/);
		assert.match(tall[0].message, /at least 2x/);
		assert.match(missing[0].message, /Could not verify/);
	});

	it('checks remote raster pixels and reports HTTP failures without retries', async t => {
		let requests = 0;
		const server = http.createServer((request, response) => {
			requests++;
			if (request.url === '/missing.gif') {
				response.writeHead(404).end();
				return;
			}

			if (request.url === '/large.gif') {
				response.end(Buffer.alloc(6 * 1024 * 1024));
				return;
			}

			response.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		t.after(() => new Promise((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
		}));
		const base = `http://127.0.0.1:${server.address().port}`;
		const valid = await lint(`# Awesome\n\n<img src="${base}/logo.gif" width="0.5">\n`, os.tmpdir());
		const invalid = await lint(`# Awesome\n\n<img src="${base}/logo.gif" width="1">\n`, os.tmpdir());
		const missing = await lint(`# Awesome\n\n<img src="${base}/missing.gif" width="1">\n`, os.tmpdir());
		const large = await lint(`# Awesome\n\n<img src="${base}/large.gif" width="1">\n`, os.tmpdir());
		assert.equal(valid.length, 0);
		assert.match(invalid[0].message, /at least 2x/);
		assert.match(missing[0].message, /Could not verify/);
		assert.match(large[0].message, /Could not verify/);
		assert.equal(requests, 4);
	});
});
