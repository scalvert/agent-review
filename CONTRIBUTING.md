# Contributing

Read [AGENTS.md](AGENTS.md) for the layout and the rules. They apply to people as well as agents.

## Commands

```sh
npm ci                  # install
npm run build           # build dist/ with tsup
npm test                # run the Vitest tests against the source
npm run typecheck       # tsc --noEmit
npm run lint            # ESLint (npm run lint:fix to fix)
npm run format:check    # Prettier (npm run format to rewrite)
npm run test:package    # pack and smoke-test the package, after a build
npm run test:all        # all of the above
```

Run `npm test`, `npm run typecheck`, `npm run lint` and `npm run format:check` before you open a pull request.

## Pull request labels

Give each pull request one label. The changelog for a release is grouped by them.

| Label           | Use for                              |
| --------------- | ------------------------------------ |
| `breaking`      | A change a consumer has to act on.   |
| `enhancement`   | A new feature or option.             |
| `bug`           | A fix.                               |
| `documentation` | Docs only.                           |
| `internal`      | Tooling, tests, CI and dependencies. |

The factory adds `needs-human` to an issue it could not finish. Do not add it to pull requests.
