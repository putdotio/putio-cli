# Transfers watch

`verify.sh smoke` checks both outcomes. At 100% `COMPLETING` still has no file.
The watch must reach `COMPLETED` and `files list` must include the returned `file_id`.
For `https://fail.example/sample.mkv?reason=Source%20offline`, expect `ERROR`,
`error_message: Source offline` and no file. Neither outcome is a timeout.

## Driving it with verify.sh

Start a [fresh run](./README.md) with `verify.sh start` and `verify.sh doctor`.
Sign in with `printf putilator-token | verify.sh cli login -- auth login --token-stdin --output json`.
Run `verify.sh cli add -- transfers add --url https://example.invalid/sample.mkv --output json`.
Replace `ID` with `transfers[0].id` and start the watch immediately.

- **Deadline.** `verify.sh cli deadline -- transfers watch --id ID --timeout-seconds 3 --interval-seconds 60 --output json`. Expect `timedOut: true` and two `transfers.details` polls.
- **Stream.** `verify.sh cli stream -- transfers watch --id ID --timeout-seconds 2 --interval-seconds 1 --output ndjson`. Only the last line has `timedOut: true`.
- **Finished.** `verify.sh cli finished -- transfers watch --id ID --timeout-seconds 30 --interval-seconds 1 --output json`. Expect `COMPLETED` and `timedOut: false`. Repeat on the same ID and expect one poll.

## Gotchas

Use a fresh transfer for each timeout check. The emulator finishes the sample in 14 seconds.
Run `verify.sh stop` after the last check.
For exact polling intervals, run `pnpm exec vp test run src/internal/transfer-watch.test.ts` with its controlled clock.
