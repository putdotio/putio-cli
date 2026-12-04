import { Command } from "effect/cli";
import { Effect } from "effect";

import { translate } from "../i18n/index.js";
import { getOption, outputOption } from "../internal/command.js";
import { withCommandMetadata } from "../internal/command-specs.js";
import { writeOutput } from "../internal/output-service.js";
import { getTelemetryStatus, setTelemetryEnabled } from "../internal/state.js";

type TelemetryStatus = {
  readonly configPath: string;
  readonly enabled: boolean;
};

const renderTelemetryStatus = (status: TelemetryStatus) =>
  [
    status.enabled
      ? translate("cli.telemetry.status.enabled")
      : translate("cli.telemetry.status.disabled"),
    translate("cli.telemetry.status.configPath", { value: status.configPath }),
  ].join("\n");

const telemetryStatus = Command.make("status", { output: outputOption }, ({ output }) =>
  Effect.flatMap(getTelemetryStatus(), (status) =>
    writeOutput(status, getOption(output), renderTelemetryStatus),
  ),
).pipe(
  withCommandMetadata(translate("cli.metadata.telemetryStatus"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "utility",
  }),
);

const telemetryDisable = Command.make("disable", { output: outputOption }, ({ output }) =>
  Effect.flatMap(setTelemetryEnabled(false), (status) =>
    writeOutput(status, getOption(output), renderTelemetryStatus),
  ),
).pipe(
  withCommandMetadata(translate("cli.metadata.telemetryDisable"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "utility",
  }),
);

const telemetryEnable = Command.make("enable", { output: outputOption }, ({ output }) =>
  Effect.flatMap(setTelemetryEnabled(true), (status) =>
    writeOutput(status, getOption(output), renderTelemetryStatus),
  ),
).pipe(
  withCommandMetadata(translate("cli.metadata.telemetryEnable"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "utility",
  }),
);

export const telemetryCommand = Command.make("telemetry", {}, () => Effect.void).pipe(
  Command.withSubcommands([telemetryStatus, telemetryDisable, telemetryEnable]),
  Command.withDescription(translate("cli.metadata.telemetry")),
);
