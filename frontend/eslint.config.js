// Minimal flat config — deliberately NOT a full lint suite.
//
// It exists for one rule: no-unstable-nested-components. A component declared
// inside another component's body gets a fresh identity on every render, so
// React unmounts and remounts it — which silently resets any state it holds.
// That is what slammed the Start/End Month dropdown shut on the TRF-IN month
// page (a MonthSelect declared inline, remounted by the 1s run-progress tick).
//
// Run:  npm run lint
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  { ignores: ['dist/**', 'node_modules/**', 'public/**'] },
  {
    files: ['src/**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    // react-hooks is registered but its rules are left off: the codebase is full of
    // `eslint-disable-next-line react-hooks/exhaustive-deps` comments, and a directive
    // naming a rule ESLint has never heard of is itself an error.
    plugins: { react, 'react-hooks': reactHooks },
    settings: { react: { version: 'detect' } },
    // …and with those rules off, the same directives count as "unused". Don't report that either.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      // The rule this config was added for. allowAsProps lets a component be
      // passed through a prop (a legitimate render-prop), which is not the bug.
      'react/no-unstable-nested-components': ['error', { allowAsProps: true }],
    },
  },
];
