#!/usr/bin/env node
'use strict';

// Lint Gutenberg block markup for content-between-blocks bugs.
//
// WP's block parser walks block delimiters in order. Anything between
// `<!-- /wp:X -->` and `<!-- wp:Y -->` that isn't whitespace gets parsed
// as an implicit core/html block, so the resulting page picks up stray
// custom-HTML blocks that nobody asked for.
//
// This script flags any non-whitespace gap between a "block-ends" delimiter
// (close or self-close) and the next "block-starts" delimiter (open or
// self-close), plus leading/trailing content at the document boundary.
//
// Usage: node validate-blocks.js [path]   # path or stdin
// Exit:  0 = OK, 1 = issues, 2 = invocation error.

const fs = require('fs');

const DELIM = /<!--\s*\/?wp:[\s\S]*?-->/g;

function isClose(s) { return /^<!--\s*\/wp:/.test(s); }
function isSelfClose(s) { return /\/-->\s*$/.test(s); }
function isOpen(s) { return !isClose(s) && !isSelfClose(s); }
function endsBlock(s) { return isClose(s) || isSelfClose(s); }
function startsBlock(s) { return isOpen(s) || isSelfClose(s); }

function lineOf(text, idx) {
	return text.slice(0, idx).split('\n').length;
}

function quote(s) {
	const trimmed = s.length > 80 ? s.slice(0, 77) + '...' : s;
	return JSON.stringify(trimmed);
}

function validate(text) {
	const issues = [];
	const matches = [...text.matchAll(DELIM)];

	if (matches.length === 0) {
		// No block delimiters at all; if the file isn't whitespace, it's all
		// going to be one giant core/html block. Flag if non-empty.
		if (/\S/.test(text)) {
			issues.push({
				line: 1,
				kind: 'no-blocks',
				message: 'No <!-- wp:* --> delimiters found; entire content will become a single core/html block.',
			});
		}
		return issues;
	}

	// Leading non-whitespace before the first delimiter.
	const lead = text.slice(0, matches[0].index);
	if (/\S/.test(lead)) {
		issues.push({
			line: 1,
			kind: 'leading-stray',
			gap: lead,
			next: matches[0][0],
		});
	}

	// Adjacent delimiter pairs where prev ends a block and next starts one.
	for (let i = 0; i < matches.length - 1; i++) {
		const prev = matches[i];
		const next = matches[i + 1];
		if (endsBlock(prev[0]) && startsBlock(next[0])) {
			const gap = text.slice(prev.index + prev[0].length, next.index);
			if (/\S/.test(gap)) {
				issues.push({
					line: lineOf(text, prev.index + prev[0].length),
					kind: 'stray-between',
					prev: prev[0],
					gap,
					next: next[0],
				});
			}
		}
	}

	// Trailing non-whitespace after the last delimiter, if it ends a block.
	const last = matches[matches.length - 1];
	if (endsBlock(last[0])) {
		const trail = text.slice(last.index + last[0].length);
		if (/\S/.test(trail)) {
			issues.push({
				line: lineOf(text, last.index + last[0].length),
				kind: 'trailing-stray',
				prev: last[0],
				gap: trail,
			});
		}
	}

	return issues;
}

function readInput() {
	const arg = process.argv[2];
	if (arg && arg !== '-') {
		return fs.readFileSync(arg, 'utf8');
	}
	return fs.readFileSync(0, 'utf8');
}

function main() {
	let text;
	try {
		text = readInput();
	} catch (err) {
		process.stderr.write(`Could not read input: ${err.message}\n`);
		process.exit(2);
	}

	const issues = validate(text);
	if (issues.length === 0) {
		process.stdout.write('OK\n');
		process.exit(0);
	}

	process.stderr.write(`Found ${issues.length} block-markup issue(s):\n`);
	for (const issue of issues) {
		switch (issue.kind) {
			case 'no-blocks':
				process.stderr.write(`  line ${issue.line}: ${issue.message}\n`);
				break;
			case 'leading-stray':
				process.stderr.write(`  line ${issue.line}: stray content before first block: ${quote(issue.gap)}\n`);
				break;
			case 'trailing-stray':
				process.stderr.write(`  line ${issue.line}: stray content after last block (after ${quote(issue.prev)}): ${quote(issue.gap)}\n`);
				break;
			case 'stray-between':
				process.stderr.write(
					`  line ${issue.line}: stray content between ${quote(issue.prev)} and ${quote(issue.next)}: ${quote(issue.gap)}\n`
				);
				break;
			default:
				process.stderr.write(`  line ${issue.line}: ${JSON.stringify(issue)}\n`);
		}
	}
	process.exit(1);
}

main();
