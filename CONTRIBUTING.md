# Contributing

Thanks for looking at this project. It is maintained by Cha Lu (Montreal) and came out of real use at Wowoyoudao.

## Before you start

- For bugs, open an issue with your OS, Bun version, Claude Code version, the step you reached, and what you expected. Please do not paste secrets, chat IDs, or full logs.
- For features, open an issue first so we can agree on the shape before you write code.

## Development

```sh
bun install --frozen-lockfile
bun test
```

The tests need no Feishu or Claude account. The local demo in `examples/restart.ts` shows the redelivery behavior end to end.

## Pull requests

- Keep the change small and focused.
- Add or update tests for behavior changes.
- If you used an AI coding assistant, say so in the PR description and make sure you ran the tests yourself.
