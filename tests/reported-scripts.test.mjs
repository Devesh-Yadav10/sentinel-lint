/**
 * Scripts that release 0.15.0 reports, taken from its own tests. A
 * change of a reader must not make one of them quiet by accident. A finding
 * that ends on purpose stands below with the reason.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeShellTaint } from '../src/rules/expression-taint.mjs';
import { analyzeCmdTaint } from '../src/rules/cmd-taint.mjs';
import { analyzePowerShellTaint } from '../src/rules/powershell-taint.mjs';

const READERS = { shell: analyzeShellTaint, cmd: analyzeCmdTaint, powershell: analyzePowerShellTaint };
const { reported, ended } = JSON.parse(readFileSync(new URL('./reported-scripts.json', import.meta.url), 'utf8'));

const quietNames = ([reader, script, taint, options, names]) => {
  const now = new Set(READERS[reader](script, taint, options).events.map((event) => event.sourceEnv));
  return names.filter((name) => !now.has(name));
};

test('a script that 0.15.0 reports is still reported', () => {
  assert.ok(reported.length > 1000);
  const quiet = reported.filter((entry) => quietNames(entry).length > 0).map(([reader, script]) => `${reader}: ${script}`);
  assert.deepEqual(quiet, []);
});

test('the false alarms of 0.15.0 that ended have a reason and stay quiet', () => {
  for (const { entry, reason } of ended) {
    assert.ok(reason.length > 10);
    assert.ok(quietNames(entry).length > 0, `${entry[0]}: ${entry[1]}`);
  }
});
