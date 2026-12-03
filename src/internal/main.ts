import { Cause, Effect } from "effect";

import { runCli } from "../cli.js";
import { CliAppLive } from "./app-layer.js";
import { CliCrashReporter } from "./crash-reporting.js";
import type { CrashReporterService } from "./crash-reporting.js";
import { CliOutput, detectOutputModeFromArgv } from "./output-service.js";
import { CliRuntime, StdoutClosedError } from "./runtime.js";

export const handleCliCause = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.interrupt;
  }

  if (Cause.squash(cause) instanceof StdoutClosedError) {
    return Effect.flatMap(CliRuntime, (runtime) => runtime.setExitCode(1));
  }

  return Effect.gen(function* () {
    const cliOutput = yield* CliOutput;
    const runtime = yield* CliRuntime;
    const outputMode = detectOutputModeFromArgv(runtime.argv, runtime.isInteractiveTerminal);

    yield* cliOutput.error(cliOutput.formatError(Cause.squash(cause), outputMode));
    yield* runtime.setExitCode(1);

    if (Cause.hasDies(cause)) {
      const crashReporter = yield* CliCrashReporter;
      yield* Effect.promise(async () => {
        try {
          await crashReporter.capture("effect_defect");
        } catch {}
      });
    }
  });
};

export const main = (crashReporter: CrashReporterService) =>
  Effect.scoped(
    Effect.flatMap(CliRuntime, (runtime) => runCli(runtime.argv)).pipe(
      Effect.catchCause(handleCliCause),
      Effect.provide(CliAppLive),
      Effect.provideService(CliCrashReporter, crashReporter),
    ),
  );
