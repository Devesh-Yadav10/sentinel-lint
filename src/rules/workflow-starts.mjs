/**
 * Places where the repository starts a workflow of its own and gives it inputs:
 * `gh workflow run`, calls of the REST API and actions made for it. Whoever
 * starts that place then has a say in the inputs, not only a person with write
 * access. Anything that is not read for sure counts for every workflow.
 *
 * Pure module: no file system, process or network access.
 */

import { describeExpression } from './expressions.mjs';

// Text for people. Everything else can be a script.
const DOCUMENT_RE = /\.(?:md|mdx|markdown|txt|rst|adoc|html?|css|svg)$/i;
const START_RE = /\bgh\b(?:[^\n]|\\\n){0,200}?\bworkflow\b['"\s,\\]{1,20}run\b|\/dispatches\b|create_?workflow_?dispatch\w*|create_?dispatch\s*\(/gi;
// An API client lists every address that it knows. That starts nothing.
const API_TABLE_RE = /createWorkflowDispatch["']?\s*:\s*\[\s*["'][^"'\n]*["']\s*,?\s*\]/g;
const DISPATCH_ACTION_RE = /workflow[-_]?dispatch|dispatch[-_](?:\w+[-_])?workflow|trigger[-_](?:\w+[-_])?workflow|workflow[-_]trigger|return-dispatch/i;
const MAYBE_DISPATCH_RE = /dispatch|trigger/i;
const WORKFLOW_KEY_RE = /^workflow(?:[-_]?(?:id|file|name|file[-_]?name))?$/i;
const FIXED_NAME_RE = /^(?!\d+$)[\w. ()&:+-]+$/;
const MAX_CALL = 2000;
// No script starts so many. Behind it, any workflow counts as started.
const MAX_STARTS_PER_FILE = 200;

/** Text without expressions whose value nobody from outside can write. */
function withoutKnown(text) {
  return text.replace(/\$\{\{(.*?)\}\}/gs, (all, expression) => {
    const { untrusted, unknown } = describeExpression(expression);
    return untrusted || unknown ? all : 'x';
  });
}

/** One command: to the end of the line, with the lines that continue it. */
function commandAt(text, start) {
  let end = start;
  for (;;) {
    const next = text.indexOf('\n', end);
    if (next === -1 || next - start > MAX_CALL) return text.slice(start, next === -1 ? start + MAX_CALL : next);
    end = next + 1;
    // A folded YAML script has its options on lines of their own.
    if (text[next - 1] !== '\\' && !/^[ \t]*-{1,2}\w/.test(text.slice(end, end + 200))) return text.slice(start, next);
  }
}

/** Name of the workflow behind `gh workflow run`, null when it is not fixed. */
function ghTarget(command) {
  const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index].replace(/^(["'])(.*)\1$/, '$2');
    if (word === '\\' || word === '--json') continue;
    if (/^(?:-[rRfF]|--(?:ref|repo|field|raw-field))$/.test(word)) index += 1;
    else if (!word.startsWith('-')) return FIXED_NAME_RE.test(word) ? word : null;
  }
  return null;
}

/** What `gh workflow run` does here: undefined for a start without text from elsewhere. */
function readGh(text, start, matched) {
  // As a list of words in a program, only a name with a file ending is sure.
  if (/['",]/.test(matched)) return { name: /^[\s'",]*([\w.-]+\.ya?ml)['"]/.exec(text.slice(start, start + 200))?.[1] ?? null };
  const command = withoutKnown(commandAt(text, start));
  const rest = command.replace(/\s[|;&]{1,2}\s.*$/s, '');
  const fromFile = /--json\b|=@/.test(rest);
  if (!fromFile && !/[$`%]/.test(rest)) return undefined;
  const hasInputs = fromFile || /(?:^|\s)(?:-[fF]|--(?:raw-)?field)/.test(rest) || /[$`%]/.test(rest.replace(/"\$(?:\w+|\{\w+\})"/g, ''));
  return hasInputs ? { name: ghTarget(rest) } : undefined;
}

/** What an API call does here. The name of the workflow is near the call. */
function readCall(text, start, matched) {
  let near = text.slice(start, start + MAX_CALL);
  if (matched.startsWith('/')) {
    const lineStart = text.lastIndexOf('\n', start) + 1;
    const before = text.slice(Math.max(lineStart, start - 300), start);
    const named = /\/workflows\/([^/\s]*)$/.exec(before);
    if (named === null) return /\brepos\/[^/\s]+(?:\/[^/\s]+)?$/.test(before) ? undefined : { name: null };
    if (/^[\w.-]+\.ya?ml$/.test(named[1])) return { name: named[1] };
    const constant = /^\$\{(\w+)\}$/.exec(named[1]);
    if (constant !== null) return { name: constantName(text, constant[1]) };
    if (named[1] !== '{workflow_id}') return { name: null };
  } else {
    // The arguments, when they are written out: without inputs there is nothing to pass.
    // Without a bracket behind it, the function is given to something else.
    const opening = /^["'\]]*\s*\(/.exec(near);
    if (!matched.endsWith('(') && opening === null) return { name: null };
    let depth = 1;
    let end = 0;
    if (opening !== null) near = near.slice(opening[0].length);
    for (; end < near.length && depth > 0; end += 1) depth += near[end] === '(' ? 1 : near[end] === ')' ? -1 : 0;
    const given = near.slice(0, end);
    if (depth === 0 && /^\s*\{/.test(given) && !/\binputs\b|\.\.\./.test(given)) return undefined;
  }
  const id = /\bworkflow_id["']?\s*[:=]\s*(?:(["'`])([^"'`]*)\1)?/.exec(near);
  if (id !== null) return { name: id[2] !== undefined && FIXED_NAME_RE.test(id[2]) ? id[2] : null };
  return { name: null };
}

/** Value of a JavaScript constant with the name of a workflow file, or null. */
function constantName(text, name) {
  const found = [...text.matchAll(new RegExp(`\\b${name}\\s*=[^=]`, 'g'))];
  if (found.length !== 1) return null;
  const at = found[0].index;
  return /\bconst\s+$/.test(text.slice(Math.max(0, at - 20), at)) ? /^\w+\s*=\s*(["'])([\w.-]+\.ya?ml)\1/.exec(text.slice(at, at + 300))?.[2] ?? null : null;
}

function isComment(text, start) {
  const line = text.slice(Math.max(text.lastIndexOf('\n', start - 1) + 1, start - 2000), start);
  return /^\s*(?:- )?(?:#|\/\/)/.test(line);
}

function startsInText(file) {
  if (DOCUMENT_RE.test(file.path)) return [];
  if (file.text.search(START_RE) === -1) return [];
  const text = file.text.replace(API_TABLE_RE, (table) => table.replace(/[^\n]/g, ' '));
  const starts = [];
  let left = MAX_STARTS_PER_FILE;
  for (const match of text.matchAll(START_RE)) {
    if (isComment(text, match.index)) continue;
    left -= 1;
    if (left === 0) {
      starts.push({ name: null, file: file.path, offset: match.index });
      break;
    }
    const end = match.index + match[0].length;
    const found = match[0].startsWith('g') || match[0].startsWith('G') ? readGh(text, end, match[0]) : readCall(text, match[0].startsWith('/') ? match.index : end, match[0]);
    if (found !== undefined) starts.push({ ...found, file: file.path, offset: match.index });
  }
  return starts.map(({ offset, ...start }) => ({ ...start, ...positionOf(text, offset) }));
}

function positionOf(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  let line = 1;
  for (let at = text.indexOf('\n'); at !== -1 && at < lineStart; at = text.indexOf('\n', at + 1)) line += 1;
  return { line, column: offset - lineStart + 1 };
}

/** An action of others that starts a workflow, by its name. */
function startByAction(call, file) {
  const name = call.uses.split('@')[0];
  const key = call.with.find((value) => WORKFLOW_KEY_RE.test(value.name));
  const isStart = DISPATCH_ACTION_RE.test(name) || (key !== undefined && MAYBE_DISPATCH_RE.test(name));
  // A reusable workflow of others is not an action, whatever its name is.
  if (!isStart || /^\.|^\$\/|^docker:|\.ya?ml$|repository[-_]?dispatch/i.test(name)) return null;
  const isKnown = call.with.every((value) => value.expressions.every(({ text }) => {
    const { reaches, unknown } = describeExpression(text, call.scope);
    return !reaches && !unknown;
  }));
  if (isKnown) return null;
  return { name: key !== undefined && FIXED_NAME_RE.test(key.value.trim()) ? key.value.trim() : null, file, line: call.line, column: call.column };
}

/**
 * The first place that can start each workflow with inputs.
 * @param {object[]} files Every scanned file.
 * @param {Map<string, object>} workflows Models of the workflows that can be started, by path.
 * @param {Map<string, object>} models Models of all workflows and actions, by path.
 * @returns {Map<string, {file: string, line: number, column: number, named: boolean}>}
 */
export function findWorkflowStarts(files, workflows, models) {
  const reached = new Map();
  if (workflows.size === 0) return reached;
  const starts = files.flatMap(startsInText);
  for (const [file, model] of models) for (const call of model.calls) starts.push(startByAction(call, file));

  const names = new Map();
  const add = (name, file) => {
    const key = name.trim().toLowerCase();
    if (!names.has(key)) names.set(key, []);
    names.get(key).push(file);
  };
  for (const [file, model] of workflows) {
    const base = file.slice(file.lastIndexOf('/') + 1);
    add(base, file);
    add(base.replace(/\.ya?ml$/i, ''), file);
    for (const name of model.names) add(name, file);
  }
  let toAny = null;
  for (const start of starts) {
    if (start === null) continue;
    const { name, ...place } = start;
    if (name === null) toAny ??= { ...place, named: false };
    // Another name belongs to a workflow of another repository.
    else for (const file of names.get(name.trim().toLowerCase()) ?? []) if (!reached.has(file)) reached.set(file, { ...place, named: true });
  }
  if (toAny !== null) for (const file of workflows.keys()) if (!reached.has(file)) reached.set(file, toAny);
  return reached;
}
