# Contributing

Thanks for taking a look. DataCanvas is a portfolio project, but issues and pull requests are welcome.

## Setup

```bash
nvm use            # Node 22 (.nvmrc); 22.12 or newer is required
npm ci
npm run dev
```

## Before you open a pull request

```bash
npm run check      # oxlint, TypeScript, Vitest
npm run demo       # must end with "Demo complete."
npm run build && npm run e2e   # browser tests, see docs/testing.md
```

## Ground rules

- `src/core` stays free of React, the DOM and the engine.
- The UI sends typed query specs; it never builds SQL.
- A new formula function or query kind needs an implementation in both the compiler and the reference
  evaluator (`core/oracle.ts`), and a test that the engine and the oracle agree.
- Sample data is synthetic. Regenerate it with `npm run fixtures`; never commit real personal data.
- Keep the production CSP intact; nothing may load from another origin.
