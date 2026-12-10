import js from "@eslint/js";
import tsParser from "@typescript-eslint/parser";
import globals from "globals";
import requireCliEnv from "./eslint-rules/require-cli-env.mjs";

// The kinds that start sessions plan in their own modules and hand `turnFor`
// a plan for `launchPlan`. turn.mjs may not take a planner's own helpers, so
// a new feature that starts sessions goes in its planner, not in `turnFor`.
// `hookFor`, `duePeriodics` and `periodicPrompt` stay allowed: an event fire
// and `run` use them. no-restricted-imports does not see `import()`.
const PLANNER_HELPERS = [
  { module: "dispatch-router", importNames: ["planSchedule"] },
  { module: "unblocked", importNames: ["ticketRow", "rowOf", "readyPrompt", "specPrompt"] },
  { module: "hooks", importNames: ["hookPrompt"] },
  { module: "ready-work", importNames: ["ticketStatus", "mayPickUp", "mayStartSpec"] },
];
const refusePlannerHelpers = [
  "error",
  {
    patterns: PLANNER_HELPERS.map(({ module, importNames }) => ({
      // A query or fragment on the path still loads the same module.
      regex: `(^|/)${module}\\.mjs([?#].*)?$`,
      importNames,
      message: "turn.mjs hands a plan to launchPlan. Plan in the kind's planner module instead.",
    })),
  },
];

export default [
  // The copied parser is kept unchanged (dispatch/webhook/vendor/README.md),
  // and names rules this config does not load. A skill copied from another
  // repo is kept the same as its upstream, script and test included.
  { ignores: ["node_modules/**", "dispatch/node_modules/**", "dispatch/webhook/vendor/**", ".claude/skills/stamped-tests/**", ".claude/skills/constraints/**"] },
  {
    files: ["**/*.mjs", "**/*.js", "**/*.ts"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    plugins: {
      governor: { rules: { "require-cli-env": requireCliEnv } },
    },
    rules: {
      ...js.configs.recommended.rules,
      // A leading underscore marks a binding kept for its position.
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" }],
    },
  },
  {
    // tsc checks names and unused bindings in TypeScript.
    files: ["**/*.ts"],
    languageOptions: { parser: tsParser },
    rules: { "no-unused-vars": "off", "no-undef": "off", "no-redeclare": "off" },
  },
  {
    // Every `claude` CLI call the task spawns names the stored login's org
    // through `cliEnv`, so none depends on the CLI's profile fetch.
    files: ["dispatch/**/*.mjs"],
    rules: { "governor/require-cli-env": "error" },
  },
  {
    files: ["dispatch/turn.mjs"],
    rules: { "no-restricted-imports": refusePlannerHelpers },
  },
];
