/**
 * Governor records every session it starts (docs/constraints/dispatcher-state.md),
 * and the review leans on that record (docs/constraints/pr-review.md):
 * a PR whose session governor started keeps its human-only paths whatever
 * its ticket's label. The launcher (dispatch/launcher.mjs) writes that
 * record for every launch, so a launch that goes around it starts a session
 * nobody records.
 *
 * The CLI launch and the record write are defined by the module-level
 * `realDeps` (dispatch/real-deps.mjs) and `dynamoState`
 * (dispatch/state-table.mjs). In dispatch/turn.mjs and dispatch/cli.mjs,
 * only the `cli`, `routine` and `recordSession` options of the one
 * `launcher()` call may read a `launch`, call `recordSession`, start a
 * routine with `routineLaunch` or reach the launch script through
 * `launcherPath`. The deps `run` hands `turnFor` and the event periodics
 * carry the launcher's `start` as their `launch`, so no module past them
 * holds the CLI launch.
 *
 * The planners (dispatch/sweep.mjs, dispatch/hooks.mjs,
 * dispatch/dispatch-fire.mjs, dispatch/unblocked-fire.mjs) and the loop that
 * starts their plans (dispatch/launch-plan.mjs) are held to the same rule
 * with no exception: they start a session only through the context's `start`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { nodes, parseJs } from './helpers/ast.ts';

/** The modules that plan or start a launch past turn.mjs and cli.mjs, which define none. */
const PLANNERS = ['dispatch/launch-plan.mjs', 'dispatch/sweep.mjs', 'dispatch/hooks.mjs', 'dispatch/dispatch-fire.mjs', 'dispatch/unblocked-fire.mjs'];

/** The modules that define the launch and the record write, read past those definitions as the rest are. */
const ADAPTERS = ['dispatch/real-deps.mjs', 'dispatch/state-table.mjs'];

const FILES = ['dispatch/turn.mjs', 'dispatch/cli.mjs', ...PLANNERS, ...ADAPTERS];

/** The module-level functions that define the launch and the record write. */
const DEFINERS = new Set(['realDeps', 'dynamoState']);

/** The `launcher()` options that take the CLI launch, the routine launch and the record write. */
const WIRED = new Set(['cli', 'routine', 'recordSession']);

/** The calls that start a session or record one. */
const CALLS = new Set(['recordSession', 'routineLaunch', 'launcherPath']);

/** Each file's text, read once. */
const TEXT = Object.fromEntries(FILES.map((path) => [path, readFileSync(path, 'utf8')]));
const TURN = TEXT['dispatch/turn.mjs']!;
const CLI = TEXT['dispatch/cli.mjs']!;
const LAUNCH_PLAN = TEXT['dispatch/launch-plan.mjs']!;
const TURN_FILE = parseJs('dispatch/turn.mjs', TURN);

/** Whether `node` is a call of `launcher(...)`. */
const isLauncherCall = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'launcher';

/** Whether `node` is the module-level declaration of `realDeps` or `dynamoState`. */
const isDefiner = (node: ts.Node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && DEFINERS.has(node.name.text)
  && ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent);

/** Whether `node` is the `cli`, `routine` or `recordSession` option of a `launcher()` call. */
const isWired = (node: ts.Node) => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && WIRED.has(node.name.text)
  && ts.isObjectLiteralExpression(node.parent) && isLauncherCall(node.parent.parent) && node.parent.parent.arguments[0] === node.parent;

/** A read of a `launch`, by `.launch`, `['launch']` or destructuring, or a call that starts or records a session however it is reached. */
const bypasses = (node: ts.Node) => {
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'launch') return true;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'launch') return true;
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && (node.propertyName ?? node.name).getText() === 'launch') return true;
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
  return name !== null && CALLS.has(name);
};

/**
 * Each launch or record outside the launcher in `text`, as `path:line: code`,
 * and the number of `launcher()` calls found.
 */
const outside = (path: string, text: string) => {
  const file = parseJs(path, text);
  const found: string[] = [];
  let launchers = 0;
  const walk = (node: ts.Node) => {
    if (isDefiner(node) || isWired(node)) return;
    if (isLauncherCall(node)) launchers += 1;
    if (bypasses(node)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${path}:${line + 1}: ${node.getText()}`);
    }
    node.getChildren().forEach(walk);
  };
  walk(file);
  return { found, launchers };
};

/** `text` with `statement` added at the top of the block body of the first arrow function `pick` finds. */
const into = (path: string, text: string, pick: (n: ts.Node) => ts.Expression | undefined, statement: string) => {
  const fn = nodes(parseJs(path, text)).map(pick).find((e) => e !== undefined);
  assert.ok(fn && ts.isArrowFunction(fn) && ts.isBlock(fn.body), `${path} has the function with a body`);
  const at = fn.body.getStart() + 1;
  return text.slice(0, at) + `\n  ${statement}\n` + text.slice(at);
};

/** The initializer of the variable `name`. */
const variable = (name: string) => (n: ts.Node) => (ts.isVariableDeclaration(n) && n.name.getText() === name ? n.initializer : undefined);

/** The initializer of the property `name` of the `launcher()` call's options. */
const launcherOption = (name: string) => (n: ts.Node) => (ts.isPropertyAssignment(n) && n.name.getText() === name && ts.isObjectLiteralExpression(n.parent) && isLauncherCall(n.parent.parent) ? n.initializer : undefined);

const intoTurnFor = (statement: string) => into('dispatch/turn.mjs', TURN, variable('turnFor'), statement);

/** The initializer of the property `name` an object literal ends up with, after every spread before it. */
const propertyOf = (literal: ts.Node | undefined, name: string) => {
  if (literal === undefined || !ts.isObjectLiteralExpression(literal)) return undefined;
  const last = (is: (p: ts.ObjectLiteralElementLike) => boolean) => literal.properties.reduce((found, p, i) => (is(p) ? i : found), -1);
  const at = last((p) => ts.isPropertyAssignment(p) && p.name.getText() === name);
  return at > last(ts.isSpreadAssignment) ? (literal.properties[at] as ts.PropertyAssignment).initializer : undefined;
};

/** The text of the `cli.launch` that an object literal of deps ends up with, after every spread before each. */
const launchOf = (deps: ts.Node | undefined) => propertyOf(propertyOf(deps, 'cli'), 'launch')?.getText();

describe('fitness: every launch goes through the launcher (pr-review.md)', () => {
  test('turn.mjs, cli.mjs, the planners and the adapters read a launch and start or record a session only in realDeps, dynamoState and the launcher() call\'s options', () => {
    const found = FILES.flatMap((path) => outside(path, TEXT[path]!).found);
    assert.deepEqual(found, []);
  });

  test('no planner builds a launcher or defines realDeps or dynamoState', () => {
    for (const path of PLANNERS) {
      assert.equal(outside(path, TEXT[path]!).launchers, 0, path);
      assert.deepEqual(nodes(parseJs(path, TEXT[path]!)).filter(isDefiner).map((n) => n.name.getText()), [], path);
    }
  });

  test('a CLI launch or a session record in launchPlan past the launcher fails it', () => {
    for (const statement of ['void deps.launch(plan);', 'const { launch } = ctx;', 'void ctx.state.recordSession(\'https://claude.ai/code/session_x\');']) {
      assert.equal(outside('dispatch/launch-plan.mjs', into('dispatch/launch-plan.mjs', LAUNCH_PLAN, variable('launchPlan'), statement)).found.length, 1, statement);
    }
  });

  test('turn.mjs builds its launcher in one launcher() call, and realDeps and dynamoState are defined in modules of their own', () => {
    assert.equal(outside('dispatch/turn.mjs', TURN).launchers, 1);
    assert.deepEqual(nodes(TURN_FILE).filter(isDefiner).map((n) => n.name.getText()), []);
    for (const [path, name] of [['dispatch/real-deps.mjs', 'realDeps'], ['dispatch/state-table.mjs', 'dynamoState']] as const) {
      assert.deepEqual(nodes(parseJs(path, readFileSync(path, 'utf8'))).filter(isDefiner).map((n) => n.name.getText()), [name], path);
    }
  });

  test('run hands turnFor the launcher\'s start as its launch, and every periodic starts through turnFor\'s launch plan', () => {
    const calls = nodes(TURN_FILE).filter((n): n is ts.CallExpression => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'turnFor');
    assert.deepEqual(calls.map((c) => c.expression.getText()), ['turnFor']);
    for (const call of calls) assert.equal(launchOf(call.arguments[1]), 'launches.start', call.expression.getText());
  });

  test('a CLI launch in turnFor past the launcher fails it, by a property, an index or destructuring', () => {
    for (const statement of ['void deps.launch(invocation);', 'void deps[\'launch\'](invocation);', 'const { launch } = deps;']) {
      assert.equal(outside('dispatch/turn.mjs', intoTurnFor(statement)).found.length, 1, statement);
    }
  });

  test('a session record in turnFor past the launcher fails it, by deps.state or a bare call', () => {
    assert.equal(outside('dispatch/turn.mjs', intoTurnFor('void deps.state.recordSession(\'https://claude.ai/code/session_x\');')).found.length, 1);
    assert.equal(outside('dispatch/turn.mjs', intoTurnFor('void recordSession(\'https://claude.ai/code/session_x\');')).found.length, 1);
  });

  test('a routine or a launch script started in turnFor past the launcher fails it', () => {
    assert.equal(outside('dispatch/turn.mjs', intoTurnFor('void routineLaunch(deps);')).found.length, 1);
    assert.equal(outside('dispatch/turn.mjs', intoTurnFor('void spawn(\'python3\', [launcherPath()]);')).found.length, 1);
  });

  test('a CLI launch in one of the launcher() call\'s other options fails it', () => {
    assert.equal(outside('dispatch/turn.mjs', into('dispatch/turn.mjs', TURN, launcherOption('suffix'), 'void deps.launch(invocation);')).found.length, 1);
  });

  test('a CLI launch in cli.mjs, through the deps it builds, fails it', () => {
    assert.equal(outside('dispatch/cli.mjs', into('dispatch/cli.mjs', CLI, variable('oneTurn'), 'void deps().launch(eventOf());')).found.length, 1);
  });

  test('a nested realDeps is no definer: a launch inside it fails it', () => {
    assert.equal(outside('dispatch/cli.mjs', into('dispatch/cli.mjs', CLI, variable('oneTurn'), 'const realDeps = () => deps().launch(eventOf());')).found.length, 1);
  });
});
