# Home Fairy client

React + TypeScript + Vite. Commands, structure and conventions are in
`.specs/PROJECT_SPEC.md` at the repo root.

## Lint

`npm run lint` runs [oxlint](https://oxc.rs/docs/guide/usage/linter) with
`.oxlintrc.json`. Its rules are the ones the earlier ESLint setup ran
(`@eslint/js` recommended, `typescript-eslint` recommended,
`eslint-plugin-react-hooks` recommended, `react-refresh/only-export-components`),
carried over rule by rule. Existing `// eslint-disable-next-line <rule>`
comments are honoured, and an unused one is reported as a warning.

Not carried over, because nothing here needs them: `no-octal` (TypeScript
already refuses octal literals), and `react-hooks/config` and
`react-hooks/gating` (they configure the React Compiler, which this client
does not use).
