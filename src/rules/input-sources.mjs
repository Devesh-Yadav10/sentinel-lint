/**
 * Who can write a workflow or action input.
 *
 * A pull request title is written by anyone. An input is set by the person who
 * starts the workflow by hand, which takes write access, or by the workflow
 * that calls it. The callers are looked up in the scanned repository, through
 * as many reusable workflows and local actions as the text passes.
 *
 * Pure module: no file system, process or network access.
 */

import path from 'node:path';
import { withLimits } from '../limits.mjs';
import { ANY_INPUT, EMPTY_SCOPE, EVENT_INPUT, describeExpression } from './expressions.mjs';
import { readWorkflow } from './workflow-steps.mjs';

const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ACTION_RE = /(?:^|\/)action\.ya?ml$/i;
const MAX_SNIPPET = 70;
// Events that a person without write access starts.
const OUTSIDE_EVENTS = ['pull_request_target', 'issue_comment', 'issues', 'discussion', 'discussion_comment', 'workflow_run', 'pull_request', 'fork', 'gollum'];

const BY_HAND_NOTE = 'Only someone with write access, who can run this workflow by hand, sets this input.';
const CALLED_NOTE = 'No call in this repository is known to pass text from outside contributors to this input.';

function shorten(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_SNIPPET ? `${line.slice(0, MAX_SNIPPET)}...` : line;
}

/** Scanned files that `uses:` can mean. `./x`, `./checkout/x` and `owner/repo/x@ref` all count. */
function localTargets(uses, known) {
  const at = uses.indexOf('@');
  const plain = path.posix.normalize(at === -1 ? uses : uses.slice(0, at)).replace(/\/+$/, '');
  const start = plain.lastIndexOf('.github/');
  if (start === -1 || (start > 0 && plain[start - 1] !== '/')) return [];
  const target = plain.slice(start);
  return [target, `${target}/action.yml`, `${target}/action.yaml`].filter((candidate) => known.has(candidate));
}

/**
 * Follow text of outside contributors through every call in the repository.
 * `fed` has the inputs it can reach, with the place where it enters. An input
 * has null there when the callers of its file are not in this repository.
 */
function indexInputs(files) {
  const known = new Map();
  let partial = false;
  // The rules report the limits of these files where they read them.
  withLimits(null, () => {
    for (const file of files) {
      if (!WORKFLOW_RE.test(file.path) && !ACTION_RE.test(file.path)) continue;
      const model = readWorkflow(file.text);
      partial ||= model.limited;
      known.set(file.path, model);
    }
  });

  const called = new Set();
  const fed = new Map();
  const passedOn = new Map();
  const queue = [];
  const entries = [];

  function feed(target, name, evidence) {
    if (!fed.has(target)) fed.set(target, new Map());
    const inputs = fed.get(target);
    if (inputs.has(name)) return;
    inputs.set(name, evidence);
    // For a script that prints all inputs, or one whose name is not fixed.
    if (!inputs.has(ANY_INPUT)) inputs.set(ANY_INPUT, evidence);
    queue.push({ target, name, evidence });
  }

  // Without a scope the same expression always means the same.
  const plain = new Map();
  function describe(text, scope) {
    if (scope !== EMPTY_SCOPE) return describeExpression(text, scope);
    if (!plain.has(text)) plain.set(text, describeExpression(text));
    return plain.get(text);
  }

  function pass(file, target, value, scope) {
    for (const { text } of value.expressions) {
      const { outsider, inputs } = describe(text, scope);
      const name = value.name.toLowerCase();
      if (outsider) entries.push({ target, name, evidence: { file, line: value.line, column: value.column, text: shorten(text) } });
      if (inputs.length === 0) continue;
      if (!passedOn.has(file)) passedOn.set(file, new Map());
      const edges = passedOn.get(file);
      for (const input of inputs) {
        if (!edges.has(input)) edges.set(input, []);
        edges.get(input).push({ target, name });
      }
    }
  }

  function drain() {
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      const edges = passedOn.get(next.target);
      for (const input of [next.name, ANY_INPUT]) {
        for (const edge of edges?.get(input) ?? []) feed(edge.target, edge.name, next.evidence);
      }
      // The first input that is reached has already fed what prints any input.
      edges?.delete(ANY_INPUT);
    }
  }

  for (const [file, model] of known) {
    for (const value of model.inputDefaults) pass(file, file, value, EMPTY_SCOPE);
    for (const call of model.calls) {
      for (const target of localTargets(call.uses, known)) {
        called.add(target);
        for (const value of call.with) pass(file, target, value, call.scope);
      }
    }
  }
  // Of several ways in, name one that an outside event starts by itself.
  const startsOutside = ({ evidence }) => OUTSIDE_EVENTS.some((name) => known.get(evidence.file).control.triggerNames.has(name));
  for (const entry of [...entries.filter(startsOutside), ...entries.filter((candidate) => !startsOutside(candidate))]) {
    feed(entry.target, entry.name, entry.evidence);
    drain();
  }

  // An action outside .github is made for other repositories, and so is
  // anything that nothing here calls.
  const open = new Set();
  for (const [file, model] of known) {
    const callable = WORKFLOW_RE.test(file) ? model.control.triggerNames.has('workflow_call') : true;
    if (!callable || (called.has(file) && file.startsWith('.github/'))) continue;
    open.add(file);
    for (const [input, edges] of passedOn.get(file) ?? []) {
      if (input !== EVENT_INPUT) for (const edge of edges) feed(edge.target, edge.name, null);
    }
  }
  drain();
  return { partial, open, fed };
}

const indexes = new WeakMap();

function indexFor(files) {
  if (!indexes.has(files)) indexes.set(files, indexInputs(files));
  return indexes.get(files);
}

/**
 * Judge untrusted text by who can write it. The result is added to a finding:
 * `lesser` when it is only an input that no outside contributor is known to
 * reach, and a note about the way to the input when there is something to say.
 *
 * @param {object} ctx Rule context.
 * @param {{outsider: boolean, inputs: string[]}} source From describeExpression or an env scope.
 */
export function judgeSource(ctx, source) {
  if (source.outsider !== false || source.inputs.length === 0) return {};
  const names = source.inputs.filter((name) => name !== EVENT_INPUT);
  const workflow = WORKFLOW_RE.test(ctx.path);
  const triggers = workflow ? readWorkflow(ctx.text).control.triggerNames : new Set();
  const callable = !workflow || triggers.has('workflow_call');
  if (names.length === 0 || !callable) {
    return callable || triggers.has('workflow_dispatch') ? { lesser: true, note: BY_HAND_NOTE } : {};
  }

  const { partial, open, fed } = indexFor(ctx.files);
  if (partial || open.has(ctx.path)) return {};
  const reached = fed.get(ctx.path) ?? new Map();
  const found = names.filter((name) => reached.has(name)).map((name) => reached.get(name));
  if (found.length === 0) return { lesser: true, note: CALLED_NOTE };
  const evidence = found.find((entry) => entry !== null);
  if (evidence === undefined) return {};
  return {
    note: `Outside contributors can reach this input: ${evidence.file}:${evidence.line} passes "\${{ ${evidence.text} }}".`,
    related: [{ file: evidence.file, line: evidence.line, column: evidence.column, message: 'outside text enters an input here', kind: 'actions/input-source' }],
  };
}
