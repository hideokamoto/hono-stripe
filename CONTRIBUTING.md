# Contributing

## Mutation testing

Mutation testing breaks the code on purpose and checks that the unit tests notice. It needs
Node.js 24 or later, and no stripe-mock.

|            | Pull requests                                | Weekly, on `main`                       |
| ---------- | -------------------------------------------- | --------------------------------------- |
| Tool       | [mutator](https://github.com/mizchi/mutator) | [StrykerJS](https://stryker-mutator.io) |
| Settings   | `mutator.config.json`                        | `stryker.config.json`                   |
| Checks     | The functions the branch changed             | Every file directly in `src/`           |
| Fails when | Never; it only reports                       | The score is below `thresholds.break`   |

Both run on CircleCI (`.circleci/mutation.yml`), which keeps the HTML report as an artifact. A new
directory under `src/` is checked on pull requests as is; add it to `mutate` in
`stryker.config.json` to include it in the weekly run.

```sh
pnpm test:mutation --since main    # the functions changed since main; report in .mutator/report/
pnpm test:mutation:critical        # the weekly run; report in reports/mutation/
pnpm test:mutation:critical --mutate src/dedupe.ts
```

An undetected change is a question, not always a gap: add a test when a user could notice the
difference in a response, a return value or a stored value. Leave it when the behavior stays the same.
