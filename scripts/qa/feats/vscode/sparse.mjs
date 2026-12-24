// An agent-written candidate. Only patch Fast Anything's private edit copy.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const file = 'src/vs/base/common/filters.ts';
const blob = '5e2a6ff6d9e73cc279b87ff50fc02bf566db6680';
const branch = `
	// A string search can jump over columns that cannot be a diagonal.
	// Keep the full implementation for non-standard bounds and debug output.
	if (!_debug && (patternStart | 0) === patternStart && patternStart >= 0
		&& (wordStart | 0) === wordStart && wordStart >= 0
		&& typeof pattern === 'string' && typeof word === 'string'
		&& typeof patternLow === 'string' && patternLow.length >= patternLen
		&& typeof wordLow === 'string' && wordLow.length >= wordLen && wordLow.length <= 512) {
		return _sparseScore(pattern, patternLow, patternStart, patternLen, word, wordLow, wordStart, wordLen, options);
	}
`;
const implementation = `
// Each cell is either a winning diagonal, or a gap pointing back to one.
// A gap pays only once, on its first step away from a diagonal. Keep each
// winning diagonal and what the next cell would do if it were a gap.
const _slots = _maxLen * _maxLen + 1;
const _pos = new Uint8Array(_slots);
const _span = new Uint8Array(_slots);
const _value = new Int32Array(_slots);
const _gapValue = new Int32Array(_slots);
const _gapFrom = new Uint16Array(_slots);
const _rowEnd = new Uint16Array(_maxLen);
let _asciiFlags: Uint8Array | undefined;

function _classifyAscii() {
	const flags = new Uint8Array(128);
	for (let i = 0; i < flags.length; i++) {
		const s = String.fromCharCode(i);
		flags[i] = isSeparatorAtPos(s, 0) ? 1 : isWhitespaceAtPos(s, 0) ? 2 : 0;
	}
	return flags;
}

function _sparseScore(
	pattern: string, patternLow: string, patternStart: number, patternLen: number,
	word: string, wordLow: string, wordStart: number, wordLen: number, options: FuzzyScoreOptions
): FuzzyScore | undefined {
	let cursor = wordStart;
	for (let p = patternStart; p < patternLen; p++) {
		const match = wordLow.indexOf(patternLow[p], cursor);
		if (match < 0 || match > wordLen - (patternLen - p)) {
			return undefined;
		}
		_minWordMatchPos[p] = match;
		cursor = match + 1;
	}
	cursor = wordLen;
	for (let p = patternLen - 1; p >= patternStart; p--) {
		cursor = wordLow.lastIndexOf(patternLow[p], cursor - 1);
		_maxWordMatchPos[p] = cursor;
	}
	const flags = _asciiFlags ??= _classifyAscii();
	let strong = false;
	let next = 1;
	let lastRow = 0;
	for (let p = patternStart; p < patternLen; p++) {
		const start = next;
		const min = _minWordMatchPos[p];
		const max = _maxWordMatchPos[p];
		const letter = patternLow[p];
		let prev = lastRow;
		let j = min;
		while (true) {
			let run = 0;
			let base = 0;
			if (lastRow !== 0) {
				// Find the previous row's decision immediately before this match.
				while (prev + 1 < start && _pos[prev + 1] < j) {
					prev++;
				}
				if (_pos[prev] === j - 1) {
					run = _span[prev];
					base = _value[prev];
				} else {
					base = _gapValue[prev];
				}
			}
			// Compute each character class once. A separator after a separator
			// receives the same base score as the first separator in a run.
			const here = wordLow.charCodeAt(j);
			const before = j === 0 ? 0 : wordLow.charCodeAt(j - 1);
			const upper = word.charCodeAt(j) !== here;
			const boundary = before < 128 ? flags[before] !== 0 : isSeparatorAtPos(wordLow, j - 1);
			const gapLocation = upper || boundary;
			let local = 1;
			if (j === p - patternStart || (upper && (j === 0 || word.charCodeAt(j - 1) === before))) {
				local = pattern.charCodeAt(p) === word.charCodeAt(j) ? 7 : 5;
			} else if (boundary || (here < 128 ? flags[here] === 1 : isSeparatorAtPos(wordLow, j))) {
				local = 5;
			}
			if (p === patternStart) {
				if (local > 1) { strong = true; }
				if (j > wordStart) { local -= gapLocation ? 3 : 5; }
			} else if (run === 0) {
				if (gapLocation) { local += 2; }
			} else if (!gapLocation) {
				local++;
			}
			if (j + 1 === wordLen) { local -= gapLocation ? 3 : 5; }
			const score = base + local;
			const left = next - 1;
			// A tie prefers the gap. A losing diagonal doesn't change any later gap.
			if (j === min || score > _gapValue[left]) {
				_pos[next] = j;
				_value[next] = score;
				_span[next] = run + 1;
				let gap = score - 5;
				let from = next;
				if (j > min) {
					// The original can jump two cells, preferring that on a tie.
					const adjacent = _pos[left] === j - 1;
					const skip = adjacent ? _value[left] - 5 : _gapValue[left];
					if (skip >= gap) {
						gap = skip;
						from = adjacent ? left : _gapFrom[left];
					}
				}
				_gapValue[next] = gap;
				_gapFrom[next] = from;
				next++;
			}
			if (j === max) { break; }
			j = wordLow.indexOf(letter, j + 1);
		}
		_rowEnd[p] = next - 1;
		lastRow = start;
	}
	if (!strong && !options.firstMatchCanBeWeak) { return undefined; }
	const end = next - 1;
	const score = _pos[end] === wordLen - 1 ? _value[end] : _gapValue[end];
	const result = new Array<number>(patternLen - patternStart + 2) as FuzzyScore;
	result[0] = score;
	result[1] = wordStart;
	let tail = 0;
	let col = wordLen - 1;
	let last = 0;
	for (let p = patternLen - 1; p >= patternStart; p--) {
		let event = _rowEnd[p];
		while (_pos[event] > col) { event--; }
		if (_pos[event] !== col) { event = _gapFrom[event]; }
		let at = _pos[event];
		if (tail > 1 && patternLow[p] === wordLow[col]
			&& !isUpperCaseAtPos(at, word, wordLow) && tail + 1 > _span[event]) {
			at = col;
		}
		tail = at === col ? tail + 1 : 1;
		if (p === patternLen - 1) { last = at - wordStart + 1; }
		result[patternLen - p + 1] = at - wordStart;
		col = at - 1;
	}
	if (wordLen - wordStart === patternLen && options.boostFullMatch) { result[0] += 2; }
	result[0] -= last - patternLen;
	return result;
}
`;

export function candidate(text) {
  const clean = text.replaceAll('\r\n', '\n');
  const hash = createHash('sha1')
    .update('blob ' + Buffer.byteLength(clean) + '\0')
    .update(clean)
    .digest('hex');
  assert.equal(hash, blob, 'Unexpected filters.ts');
  const origin = clean.indexOf('export function fuzzyScore(');
  const position = clean.indexOf('\t// Run a simple check', origin);
  const end = clean.indexOf('function _fillInMaxWordMatchPos(', position);
  assert.ok(origin > 0 && position > origin && end > position);
  const patched =
    clean.slice(0, position) +
    branch +
    clean.slice(position, end) +
    implementation +
    '\n' +
    clean.slice(end);
  return text.includes('\r\n') ? patched.replaceAll('\n', '\r\n') : patched;
}
export function edit(workspace) {
  assert.match(workspace, /[\\/]a[1-9]\d*[\\/]edit$/);
  const path = join(workspace, file);
  assert.equal(realpathSync(path), path);
  assert.equal(lstatSync(path).nlink, 1);
  writeFileSync(path, candidate(readFileSync(path, 'utf8')));
}
if (import.meta.main) edit(process.argv[2]);
