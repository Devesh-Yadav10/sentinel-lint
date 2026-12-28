/**
 * Dangerous calls in tests. A compiler test calls eval on purpose, so it gets the lower
 * severity of its rule. It never disappears, and it keeps the full severity when the value
 * may come from outside of the repository.
 */

import { isTestFile } from '../test-files.mjs';

const TEST_NOTE = 'By its path this file is a test, a fixture or a benchmark.';

// Ways to get text that is not written in the repository: the network, a build artifact, a
// file, another program, the address or the storage of the page, or a message.
const OUTSIDE_RE = new RegExp([
  String.raw`\bfetch\w*\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\baxios\b|\bsuperagent\b|\bundici\b|\bgot\s*[.(]|\brequest\s*\(`,
  String.raw`\bhttps?\s*\.\s*\w|["'](?:node:)?https?["']|\bresponse(?:Text|XML)\b|\bajax\w*\s*\(|(?:\$|\bjQuery)\s*\.\s*(?:get|post|getScript|getJSON)\b`,
  String.raw`[Aa]rtifacts?\b|\b[Dd]ownload|\breadFile(?:Sync)?\b|\bcreateReadStream\b|\b(?:exec|execFile|spawn)Sync\b|\bprocess\s*\.\s*(?:env|argv|stdin)\b`,
  String.raw`\blocation\s*\.\s*(?:hash|search|href)\b|\bonmessage\b|\bpostMessage\b|\bevent\s*\.\s*data\b|\bdocument\s*\.\s*(?:cookie|referrer|URL)\b|\bURLSearchParams\b|\b(?:local|session)Storage\b`,
].join('|'), 'g');
const MAX_EXPRESSION = 4000;
const MAX_VALUE = 1000;
const MAX_VALUES = 200;
const MAX_NAMES = 500;

const WORD_RE = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
const WAIT_RE = /\bawait\b/;
// Test files can be very large bundles. So these start at the rare sign and look back from there,
// which is much faster than a try at every word.
// Where a name gets a value: "function a", "a = ", "a += " and "const { a, b } = ".
const BINDING_RES = [
  /\bfunction\b(?<![$.]function)\s*(?:\*\s*)?([A-Za-z_$][\w$]*)/g,
  /=(?![=>])(?<=(?<![\w$.])([A-Za-z_$][\w$]*)\s*[-+|&?]{0,2}=|(?<![\w$.])(?:const|let|var)\s*[{[]([^={}[\]]{1,300})[}\]]\s*=)/g,
];
// The names between brackets in front of "=>" or "{", and "a =>". A condition matches too, which
// only makes the check more careful.
const PARAMETER_RES = [
  /=>(?<=(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>)/g,
  /\)(?=\s*(?:=>|\{))(?<=\(([^()]{1,300})\))/g,
];
// Words of the language and things of a browser that hold no text from outside on their own.
const KNOWN_WORDS = new Set((
  'async case catch class const delete do else false finally for function if in instanceof let new null of return switch this throw true try typeof undefined var void while with ' +
  'Array Boolean Date Function JSON Math NaN Number Object String document window __html'
).split(' '));

/**
 * The expression from `start` up to its end, in code with blank strings. Null when it is
 * longer than the limit. `atComma` also ends it at a comma, as behind an assignment.
 */
function expressionAt(code, start, limit, atComma) {
  const last = Math.min(code.length, start + limit);
  let depth = 0;
  for (let index = start; index < last; index += 1) {
    const char = code[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) return code.slice(start, index);
      depth -= 1;
    } else if (depth === 0 && (char === ';' || (atComma && char === ','))) return code.slice(start, index);
  }
  return last === code.length ? code.slice(start) : null;
}

/** The offsets behind the matches, by each name in their groups. */
function placesOfNames(code, regexes) {
  const places = new Map();
  for (const regex of regexes) {
    for (const match of code.matchAll(regex)) {
      const end = match.index + match[0].length;
      for (const name of (match[1] ?? match[2]).match(WORD_RE) ?? []) {
        const known = places.get(name);
        if (known === undefined) places.set(name, [end]);
        else known.push(end);
      }
    }
  }
  return places;
}

/**
 * Tells for one file whether the expression at an offset may hold text from outside. That
 * is so when it waits for something, and when the file reads from outside at any place and
 * the value cannot be traced back to text in the file.
 */
function outsideCheck(text, code) {
  // Read on demand, because the value is fixed text in many tests.
  let hasOutside;
  let isSelfContained;
  let outside;
  let bindings;
  let parameters;
  const wordsByName = new Map();
  const traced = new Set(KNOWN_WORDS);

  function readsOutside(from, to) {
    if (!hasOutside) return false;
    outside ??= Array.from(text.matchAll(OUTSIDE_RE), (match) => match.index);
    let low = 0;
    let high = outside.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (outside[middle] < from) low = middle + 1;
      else high = middle;
    }
    return low < outside.length && outside[low] < to;
  }

  /** The words of all values that a name gets, or null when one of them may be from outside. */
  function findWords(name) {
    const places = bindings.get(name) ?? [];
    // Nobody knows what a parameter or an imported name holds.
    if (hasOutside) {
      if (places.length === 0) return null;
      parameters ??= placesOfNames(code, PARAMETER_RES);
      if (parameters.has(name)) return null;
    }
    if (places.length > MAX_VALUES) return null;
    const words = new Set();
    for (const place of places) {
      const value = expressionAt(code, place, MAX_VALUE, true);
      if (value === null || WAIT_RE.test(value) || readsOutside(place, place + value.length)) return null;
      for (const word of value.match(WORD_RE) ?? []) words.add(word);
    }
    return words;
  }

  return (start) => {
    const expression = expressionAt(code, start, MAX_EXPRESSION, false);
    // Grows while it is read.
    const names = new Set(expression?.match(WORD_RE));
    if (expression !== null && names.size === 0) return false;
    if (hasOutside === undefined) {
      hasOutside = text.search(OUTSIDE_RE) !== -1;
      isSelfContained = !hasOutside && !WAIT_RE.test(code);
    }
    if (isSelfContained) return false;
    if (expression === null || WAIT_RE.test(expression)) return true;
    const end = start + expression.length;
    bindings ??= placesOfNames(code, BINDING_RES);
    for (const name of names) {
      if (traced.has(name)) continue;
      if (names.size > MAX_NAMES) return true;
      if (!wordsByName.has(name)) wordsByName.set(name, findWords(name));
      const words = wordsByName.get(name);
      if (words === null) return true;
      for (const word of words) names.add(word);
    }
    if (readsOutside(start, end)) return true;
    for (const name of names) traced.add(name);
    return false;
  };
}

/**
 * What a rule adds to a finding whose dangerous value starts at an offset: nothing, or the
 * lower severity and the reason. `getCode` gives the text with blank comments and strings.
 * @param {object} ctx
 * @param {() => string} getCode
 * @returns {(start: number) => object}
 */
export function testCodeCheck(ctx, getCode) {
  if (ctx.config.lowerTestFindings === false || !isTestFile(ctx.path)) return () => ({});
  let isFromOutside;
  return (start) => {
    isFromOutside ??= outsideCheck(ctx.text, getCode());
    return isFromOutside(start) ? {} : { lesser: true, note: TEST_NOTE };
  };
}
