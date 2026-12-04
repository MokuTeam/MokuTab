# Notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it holds the layout, the checks and the release flow. This file adds what an agent tends to get wrong.

## Checks

Run them one at a time, never two test suites in parallel:

```sh
cd app/native-server && npx jest --coverage=false
cd app/chrome-extension && npx vitest run
cd app/native-server && npx tsc --noEmit
pnpm lint
```

Outside CI both test configs cap the workers at 2: the default of one worker per core can push a shared machine into swap. The bridge jest config transpiles without type checking to keep each worker near 500 MB, so `npx tsc --noEmit` is the type check and must pass. Do not pass a higher `--maxWorkers`; set `MOKUTAB_TEST_WORKERS` only on a machine you have to yourself.

## Writing

- No em dashes or en dashes anywhere: code, comments, docs, commit messages. Use a comma, a colon, parentheses or a new sentence.
- Conventional commits with a lower-case subject, e.g. `feat(tabs): close idle agent tabs`.
- No AI attribution in commits or pull requests.
- Test data and docs use placeholders: NetSuite account `1234567` or `1234567_SB1`, `user@example.com`, Chrome profile `work`. No real account ids, emails or company names.
- No cookie value, token, password or TOTP code in a log line, a tool result, a test fixture or an error message.

## Merging and releasing

Only open pull requests: never merge into `master`, bump versions, push a `v*` tag or publish. The maintainer (`Eithery-rc`) does that, see [Releasing](CONTRIBUTING.md#releasing).
