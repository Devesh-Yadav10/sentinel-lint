/**
 * Dangerous calls in tests. A compiler test calls eval on purpose, so a call whose whole
 * value is written in the test gets the lower severity of its rule. It never disappears.
 * Every other value keeps the full severity: a parameter, an import, the result of a call,
 * a property and an unknown name can all hold text from outside of the repository.
 */

import { isTestFile } from '../test-files.mjs';

const TEST_NOTE = 'By its path this file is a test, a fixture or a benchmark, and the value is written in it.';

const NAME_CHAR_RE = /[\w$\u200c\u200d]|[^\x00-\x7f\s]/;
const WORD_BEFORE_RE = /(?<![\w$.])[a-z]+$/;
// "import a", "import { b as a }", "function a", "class a" and what TypeScript declares.
const BINDING_WORDS = new Set(['function', 'class', 'import', 'as', 'var', 'enum', 'type', 'interface', 'namespace', 'module']);
const ASSIGNMENT_RE = /^(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>])/;
// "a as b" and "a satisfies b" in TypeScript.
const TYPE_WORD_RE = /^(?:as|satisfies)(?![\w$])/;
const LOOP_HEAD_RE = /(?<![\w$.])for(?:\s+await)?$/;
const LOOP_OR_IMPORT_RE = /^(?:of|in|from)(?![\w$])/;
// What may stand behind the bracket that closes a list of parameters, and behind a pattern
// that takes a value apart.
const BEHIND_PARAMETERS_RE = /^(?:=>|[{:])/;
const BEHIND_PATTERN_RE = /^(?:=(?!=)|(?:of|in|from)(?![\w$]))/;
const LOOK_AHEAD = 10;
// For one file, so that a scan stays fast. Behind a limit a name counts as unknown.
const MAX_NAMES = 200;
const MAX_STEPS = 4_000_000;

/**
 * Tells for one file whether a name at an offset can only hold fixed text. That is so when
 * the name stands in the block of a "const" or "let" for it, and every place in the file
 * that gives a value to this name writes fixed text. Text cannot be changed in another way,
 * as a list or an object can.
 * @param {string} code Text with blank comments and strings.
 * @param {(start: number, isFixedName: (name: string, index: number) => boolean) => boolean} isFixedValue
 * @returns {(name: string, index: number) => boolean}
 */
function fixedNameCheck(code, isFixedValue) {
  const known = new Map();
  let steps = 0;
  // Outside of strings a "\\" can be a name in another spelling, and in "with (a)" a name can be a property.
  const isUnclear = code.includes('\\') || /\bwith\s*\(/.test(code);

  function skipBlanks(from) {
    let index = from;
    while (index < code.length && /\s/.test(code[index])) index += 1;
    steps += index - from;
    return index;
  }

  /** The offset of the bracket that closes the block or the list around `from`, or the end of the code. */
  function endOfBlock(from, stopsAtStatement = false) {
    let depth = 0;
    for (let index = from; index < code.length && steps <= MAX_STEPS; index += 1) {
      steps += 1;
      const char = code[index];
      if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') {
        if (depth === 0) return index;
        depth -= 1;
      } else if (stopsAtStatement && depth === 0 && char === ';') return -1;
    }
    return stopsAtStatement ? -1 : code.length;
  }

  /** True when a name that ends before `from` may be a parameter, or stand in a pattern such as "{ a } = b". */
  function isInPattern(from) {
    for (let end = endOfBlock(from, true); end !== -1; end = endOfBlock(end + 1, true)) {
      const next = skipBlanks(end + 1);
      const behind = code.slice(next, next + LOOK_AHEAD);
      if (code[end] === ')') return BEHIND_PARAMETERS_RE.test(behind);
      if (BEHIND_PATTERN_RE.test(behind)) return true;
    }
    return false;
  }

  /** The offset behind brackets and types around a name, such as "(a) = b", "a! = b" and "(a as any) += b". */
  function skipWrapping(from) {
    let at = from;
    while (steps <= MAX_STEPS) {
      if (code[at] === ')' || (code[at] === '!' && code[at + 1] !== '=')) at += 1;
      else if (TYPE_WORD_RE.test(code.slice(at, at + LOOK_AHEAD))) {
        const end = endOfBlock(at, true);
        if (code[end] !== ')') return at;
        at = end + 1;
      } else return at;
      steps += 1;
      at = skipBlanks(at);
    }
    return at;
  }

  /** The blocks where the name holds fixed text, or none. */
  function findScopes(name) {
    const declared = [];
    const values = [];
    for (let at = code.indexOf(name); at !== -1; at = code.indexOf(name, at + name.length)) {
      steps += 1;
      const end = at + name.length;
      if (NAME_CHAR_RE.test(code[at - 1] ?? ' ') || NAME_CHAR_RE.test(code[end] ?? ' ')) continue;
      let last = at - 1;
      while (last >= 0 && /\s/.test(code[last])) last -= 1;
      // A property with the same name, but not "...a".
      if (code[last] === '.' && code[last - 1] !== '.') continue;
      const word = WORD_BEFORE_RE.exec(code.slice(Math.max(0, last - 20), last + 1))?.[0];
      const next = skipBlanks(end);
      const behind = code.slice(next, next + LOOK_AHEAD);
      const wrapped = skipWrapping(next);
      if (wrapped !== next) {
        const outside = code.slice(wrapped, wrapped + LOOK_AHEAD);
        if (ASSIGNMENT_RE.test(outside)) return [];
        let before = last - 1;
        while (before >= 0 && /\s/.test(code[before])) before -= 1;
        // "for (a! of b)" and "for await (a as T of b)" give the name another value.
        if (code[last] === '(' && LOOP_HEAD_RE.test(code.slice(Math.max(0, before - 30), before + 1))) return [];
        // In "f(a)" and "f(b, a)" the name is handed to a call, so the bracket does not wrap a target.
        const isArgument = code[last] === ',' || (code[last] === '(' && /[\w$)\]]/.test(code[before] ?? ' '));
        if (!isArgument && LOOP_OR_IMPORT_RE.test(outside)) return [];
        if (!isArgument && ',]}'.includes(outside[0] ?? ';') && isInPattern(wrapped)) return [];
      }
      if (BINDING_WORDS.has(word) || code[last] === '*' || behind.startsWith('=>') || LOOP_OR_IMPORT_RE.test(behind)) return [];
      const assignment = ASSIGNMENT_RE.exec(behind)?.[0];
      if (word === 'const' || word === 'let') {
        if (assignment !== '=') return [];
        declared.push(next + 1);
      } else if (assignment !== undefined && assignment !== '=' && assignment !== '+=') return [];
      else if (isInPattern(next)) return [];
      if (assignment !== undefined) values.push(next + assignment.length);
      if (steps > MAX_STEPS) return [];
    }
    if (!values.every((value) => isFixedValue(value, isFixedName))) return [];
    const scopes = [];
    for (const from of declared) {
      // A nested declaration is already covered by the containing scope. Do not
      // read that same block again for every declaration in a large test file.
      const previous = scopes.at(-1);
      if (previous !== undefined && from < previous.to) continue;
      scopes.push({ from, to: endOfBlock(from) });
    }
    return steps > MAX_STEPS ? [] : scopes;
  }

  function isFixedName(name, index) {
    if (isUnclear) return false;
    if (!known.has(name)) {
      if (known.size >= MAX_NAMES || steps > MAX_STEPS) return false;
      // Unknown while its own value is read.
      known.set(name, []);
      known.set(name, findScopes(name));
    }
    const scopes = known.get(name);
    let low = 0;
    let high = scopes.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const { from, to } = scopes[middle];
      if (index <= from) high = middle - 1;
      else if (index >= to) low = middle + 1;
      else return true;
    }
    return false;
  }
  return isFixedName;
}

/**
 * What a rule adds to a finding: nothing, or the lower severity and the reason. The rule
 * says how to read the value of the finding, with a check for names in it.
 * @param {object} ctx
 * @param {() => string} getCode Gives the text with blank comments and strings, or null when names say nothing in it.
 * @param {(start: number, isFixedName: (name: string, index: number) => boolean) => boolean} isFixedValue
 * @returns {(isFixed: (isFixedName: (name: string, index: number) => boolean) => boolean) => object}
 */
export function testCodeCheck(ctx, getCode, isFixedValue) {
  if (ctx.config.lowerTestFindings === false || !isTestFile(ctx.path)) return () => ({});
  let isFixedName;
  return (isFixed) => {
    if (isFixedName === undefined) {
      const code = getCode();
      isFixedName = code === null ? () => false : fixedNameCheck(code, isFixedValue);
    }
    return isFixed(isFixedName) ? { lesser: true, note: TEST_NOTE } : {};
  };
}
