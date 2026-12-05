/**
 * Each fire kind sits in one entry of `FIRE_KINDS` (dispatch/turn.mjs),
 * whose handler is called as `(fire, ctx)`. `turnFor` builds that `ctx`
 * once, and the handlers read the turn's values from it alone: the readers,
 * the configs, the served repos, the prompts, the delivery, the state, the
 * launcher's `start`, the clock, the log and the cap. A handler that reaches
 * past it to `deps` holds something a handler in a module of its own could
 * not be handed. The kinds that start sessions are each their planner's
 * call, through `planned`, which hands every plan to `launchPlan`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { nodes, parseJs } from './helpers/ast.ts';

const PATH = 'dispatch/turn.mjs';
const TURN = readFileSync(PATH, 'utf8');

/** The initializer of the top-level `const` named `name` in `file`. */
const constOf = (file: ts.SourceFile, name: string) => {
  const found = nodes(file).map((n) => (ts.isVariableDeclaration(n) && n.name.getText() === name ? n.initializer : undefined)).find((e) => e !== undefined);
  assert.ok(found, `${PATH} declares ${name}`);
  return found;
};

/** `turnFor`'s arrow function body. */
const turnForOf = (file: ts.SourceFile) => {
  const fn = constOf(file, 'turnFor');
  assert.ok(ts.isArrowFunction(fn) && ts.isBlock(fn.body), `${PATH} has turnFor with a body`);
  return fn.body;
};

/** `FIRE_KINDS`'s object literal. */
const tableOf = (file: ts.SourceFile) => {
  let table = constOf(file, 'FIRE_KINDS');
  while (ts.isParenthesizedExpression(table) || ts.isSatisfiesExpression(table) || ts.isAsExpression(table)) table = table.expression;
  assert.ok(ts.isObjectLiteralExpression(table), 'FIRE_KINDS is an object literal');
  return table;
};

/** The text of `kind`'s entry's `handle` in `text`. */
const handleOf = (text: string, kind: string) => {
  const entry = tableOf(parseJs(PATH, text)).properties.find((p) => p.name !== undefined && p.name.getText().replace(/'/g, '') === kind);
  assert.ok(entry && ts.isPropertyAssignment(entry) && ts.isObjectLiteralExpression(entry.initializer), `FIRE_KINDS has a ${kind} entry`);
  const handle = entry.initializer.properties.find((p) => p.name?.getText() === 'handle');
  assert.ok(handle && ts.isPropertyAssignment(handle), `the ${kind} entry has a handle`);
  return handle.initializer.getText();
};

/** The handlers `FIRE_KINDS` names: its entries' `handle` values, and the top-level functions they name. */
const handlersOf = (file: ts.SourceFile) => {
  const named = new Set<string>();
  const bodies: ts.Node[] = [];
  for (const entry of tableOf(file).properties) {
    if (!ts.isPropertyAssignment(entry) || !ts.isObjectLiteralExpression(entry.initializer)) continue;
    for (const p of entry.initializer.properties) {
      if (!ts.isPropertyAssignment(p) || p.name.getText() !== 'handle') continue;
      bodies.push(p.initializer);
      for (const id of nodes(p.initializer).filter(ts.isIdentifier)) named.add(id.text);
    }
  }
  for (const s of file.statements) {
    if (!ts.isVariableStatement(s)) continue;
    for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && named.has(d.name.text) && d.initializer !== undefined) bodies.push(d.initializer);
  }
  return bodies;
};

/** Each reference to `deps` in the handlers in `text`, as `line: deps`. */
const pastContext = (text: string) => {
  const file = parseJs(PATH, text);
  return handlersOf(file)
    .flatMap((body) => nodes(body))
    .filter((n): n is ts.Identifier => ts.isIdentifier(n) && n.text === 'deps' && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n))
    .map((n) => `${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.text}`);
};

/** `TURN` with `statement` put at the top of the `handleBranchRun` handler. */
const intoHandler = (statement: string) => {
  const at = TURN.indexOf('{', TURN.indexOf('const handleBranchRun = ')) + 1;
  return TURN.slice(0, at) + `\n  ${statement}\n` + TURN.slice(at);
};

describe('turnFor builds one context, and every kind\'s handler reads the turn through it', () => {
  test('turnFor declares ctx once', () => {
    const body = turnForOf(parseJs(PATH, TURN));
    const declared = nodes(body).filter((n) => ts.isVariableDeclaration(n) && n.name.getText() === 'ctx');
    assert.equal(declared.length, 1);
  });

  test('no handler the table names reads deps', () => {
    assert.ok(handlersOf(parseJs(PATH, TURN)).length > 10, 'the check reads the handlers');
    assert.deepEqual(pastContext(TURN), []);
  });

  test('a handler that reads deps fails the check', () => {
    for (const statement of ['deps.log(\'x\', {});', 'const { log } = deps;']) {
      assert.equal(pastContext(intoHandler(statement)).length, 1, statement);
    }
  });

  test('a read through ctx passes the check', () => {
    for (const statement of ['ctx.log(\'x\', {});', 'const { log } = ctx;']) {
      assert.deepEqual(pastContext(intoHandler(statement)), [], statement);
    }
  });
});

describe('the schedule, hook, unblocked and dispatch entries are one planner call each', () => {
  const PLANNERS = { hook: 'planHook', unblocked: 'planUnblocked', dispatch: 'planDispatch', periodics: 'planPeriodics' };

  test('each entry hands the fire and ctx to its planner, and does nothing else', () => {
    for (const [kind, planner] of Object.entries(PLANNERS)) assert.equal(handleOf(TURN, kind), `planned(${planner})`, kind);
    // A schedule fire is the sweep's plan, or a close's queue, which starts nothing.
    assert.match(handleOf(TURN, 'schedule'), /planned\(planSweep\)\(fire, ctx\)/);
  });

  test('an entry that plans anything itself fails the check', () => {
    const text = TURN.replace('handle: planned(planHook),', 'handle: (fire, ctx) => { plan.push(entry); return planned(planHook)(fire, ctx); },');
    assert.notEqual(handleOf(text, 'hook'), 'planned(planHook)');
  });
});

/** The mutable variables the planning branches once shared in `turnFor`, now each planner's `Plan`. */
const SHARED = ['plan', 'only', 'unread', 'periodicsUnread', 'waitsUnread', 'hooksUnrecorded', 'sweepsUnread', 'swept', 'cut', 'held', 'row', 'endedByRepo'];

/** The names `turnFor`'s own body declares at its top level, outside the functions nested in it. */
const declaredAtTop = (body: ts.Block) => body.statements
  .filter(ts.isVariableStatement)
  .flatMap((s) => s.declarationList.declarations)
  .flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : nodes(d.name).filter(ts.isIdentifier).map((n) => n.text)));

describe('every plan goes to launchPlan, and turnFor keeps none of its state', () => {
  test('turnFor declares none of the shared variables', () => {
    const declared = declaredAtTop(turnForOf(parseJs(PATH, TURN)));
    assert.deepEqual(declared.filter((name) => SHARED.includes(name)), []);
  });

  test('a shared variable declared in turnFor again fails the check', () => {
    const body = turnForOf(parseJs(PATH, TURN));
    const at = body.getStart() + 1;
    const text = TURN.slice(0, at) + '\n  let swept = 0;\n' + TURN.slice(at);
    assert.deepEqual(declaredAtTop(turnForOf(parseJs(PATH, text))).filter((name) => SHARED.includes(name)), ['swept']);
  });

  test('turn.mjs calls launchPlan once, in planned', () => {
    const file = parseJs(PATH, TURN);
    const calls = nodes(file).filter((n) => ts.isCallExpression(n) && n.expression.getText() === 'launchPlan');
    assert.equal(calls.length, 1);
    assert.equal(nodes(constOf(file, 'planned')).filter((n) => ts.isCallExpression(n) && n.expression.getText() === 'launchPlan').length, 1);
  });
});
