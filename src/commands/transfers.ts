import { Command, Flag } from "effect/cli";
import { TransferAddInputSchema } from "@putdotio/sdk";
import type { Transfer } from "@putdotio/sdk";
import { Effect, Option, Schema } from "effect";

import {
  repeatedIntegerOption,
  dryRunOption,
  fieldsOption,
  getOption,
  IdSchema,
  NonEmptyIdsSchema,
  jsonOption,
  outputOption,
  pageAllOption,
  requireEntries,
  requireFlag,
  resolveMutationInput,
  resolveReadOutputControls,
  withAuthedSdk,
  writeDryRunPlan,
  writeReadOutput,
  writeReadPages,
} from "../internal/command.js";
import { jsonInputSpecFromSchema, withCommandMetadata } from "../internal/command-specs.js";
import { translate } from "../i18n/index.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import { writeOutput } from "../internal/output-service.js";
import { renderTransfersTerminal } from "../internal/terminal/transfers-terminal.js";
import { watchTransfer } from "../internal/transfer-watch.js";
import type { TransferWatchResult } from "../internal/transfer-watch.js";

const perPageOption = Flag.Int("per-page").pipe(Flag.optional);
const callbackUrlOption = Flag.String("callback-url").pipe(Flag.optional);
const transferIdOption = Flag.Int("id");
const transferIdsOption = repeatedIntegerOption("id");
const saveParentIdOption = Flag.Int("save-parent-id").pipe(Flag.optional);
const intervalSecondsOption = Flag.Int("interval-seconds").pipe(Flag.optional);
const timeoutSecondsOption = Flag.Int("timeout-seconds").pipe(Flag.optional);
const urlOption = Flag.String("url").pipe(Flag.atLeast(0));
const optionalTransferIdOption = Flag.Int("id").pipe(Flag.optional);

const WATCH_TERMINAL_STATUSES = ["COMPLETED", "ERROR", "SEEDING"] as const;

const TransfersAddInputSchema = Schema.Array(TransferAddInputSchema).check(Schema.isNonEmpty());

const TransfersCancelInputSchema = Schema.Struct({
  ids: NonEmptyIdsSchema,
});

const TransfersSingleIdInputSchema = Schema.Struct({
  id: IdSchema,
});

const TransfersCleanInputSchema = Schema.Struct({
  ids: Schema.optional(NonEmptyIdsSchema),
});

export const isTerminalTransferStatus = (status: string) =>
  WATCH_TERMINAL_STATUSES.some((terminalStatus) => terminalStatus === status);

export const renderTransfers = (
  transfers: ReadonlyArray<{
    readonly id: number;
    readonly status: string;
    readonly percent_done: number | null;
    readonly name: string;
  }>,
) =>
  transfers
    .map(
      (transfer) =>
        `${transfer.id}\t${transfer.status}\t${transfer.percent_done}\t${transfer.name}`,
    )
    .join("\n");

export const renderTransferAddResult = (value: {
  readonly transfers: ReadonlyArray<{
    readonly id: number;
    readonly status: string;
    readonly percent_done: number | null;
    readonly name: string;
  }>;
  readonly errors: ReadonlyArray<{
    readonly status_code: number;
    readonly error_type: string;
    readonly url: string;
  }>;
}) =>
  [
    translate("cli.transfers.terminal.add.transfers", { count: value.transfers.length }),
    renderTransfers(value.transfers),
    value.errors.length === 0
      ? ""
      : [
          translate("cli.transfers.terminal.add.errors", { count: value.errors.length }),
          ...value.errors.map((error) => `${error.status_code}\t${error.error_type}\t${error.url}`),
        ].join("\n"),
  ]
    .filter((part) => part.length > 0)
    .join("\n");

export const renderTransferWatchFinishedTerminal = (value: {
  readonly id: number;
  readonly status: string;
  readonly timedOut: boolean;
}) =>
  value.timedOut
    ? translate("cli.transfers.command.watchTimedOut", { id: value.id, status: value.status })
    : translate("cli.transfers.command.watchFinished", { id: value.id, status: value.status });

const transfersList = Command.make(
  "list",
  {
    fields: fieldsOption,
    output: outputOption,
    pageAll: pageAllOption,
    perPage: perPageOption,
  },
  ({ fields, output, pageAll, perPage }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
        pageAll,
      });

      const perPageValue = Option.getOrElse(perPage, () => 20);

      yield* withAuthedSdk(({ sdk }) =>
        Effect.gen(function* () {
          const result = yield* withTerminalLoader(
            {
              message: translate("cli.transfers.command.loading"),
              output: controls.output,
            },
            sdk.transfers.list({ per_page: perPageValue }),
          );

          yield* writeReadPages({
            command: "transfers list",
            continueWithCursor: (cursor) =>
              sdk.transfers.continue(cursor, { per_page: perPageValue }),
            controls,
            initial: result,
            itemKey: "transfers",
            renderTerminalValue: renderTransfersTerminal,
          });
        }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersList"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: true,
    },
    kind: "read",
  }),
);

const transfersAdd = Command.make(
  "add",
  {
    dryRun: dryRunOption,
    output: outputOption,
    callbackUrl: callbackUrlOption,
    json: jsonOption,
    saveParentId: saveParentIdOption,
    url: urlOption,
  },
  ({ dryRun, output, callbackUrl, json, saveParentId, url }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.map(
          requireEntries(url, "Provide at least one `--url` or `--json` for `transfers add`."),
          (urls) =>
            urls.map((currentUrl) => ({
              callback_url: Option.getOrUndefined(callbackUrl),
              save_parent_id: Option.getOrUndefined(saveParentId),
              url: currentUrl,
            })),
        ),
        json,
        schema: TransfersAddInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("transfers add", input, getOption(output));
      }

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.transfers.command.adding", { count: input.length }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.transfers.addMany(input)),
      );

      yield* writeOutput(result, getOption(output), renderTransferAddResult);
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersAdd"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(TransfersAddInputSchema),
    kind: "write",
  }),
);

const transfersCancel = Command.make(
  "cancel",
  {
    dryRun: dryRunOption,
    id: transferIdsOption,
    json: jsonOption,
    output: outputOption,
  },
  ({ dryRun, id, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          ids: requireEntries(
            id,
            "Provide at least one `--id` or `--json` for `transfers cancel`.",
          ),
        }),
        json,
        schema: TransfersCancelInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("transfers cancel", input, getOption(output));
      }

      const result = yield* withAuthedSdk(({ sdk }) => sdk.transfers.cancel(input.ids));

      yield* writeOutput(result, getOption(output), () =>
        translate("cli.transfers.command.cancelled", { ids: input.ids.join(", ") }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersCancel"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(TransfersCancelInputSchema),
    kind: "write",
  }),
);

const transfersRetry = Command.make(
  "retry",
  {
    dryRun: dryRunOption,
    id: optionalTransferIdOption,
    json: jsonOption,
    output: outputOption,
  },
  ({ dryRun, id, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          id: requireFlag(getOption(id), "Provide `--id` or `--json` for `transfers retry`."),
        }),
        json,
        schema: TransfersSingleIdInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("transfers retry", input, getOption(output));
      }

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.transfers.command.retrying", { id: input.id }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.transfers.retry(input.id)),
      );

      yield* writeOutput(result, getOption(output), (value) =>
        renderTransfersTerminal({ transfers: [value] }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersRetry"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(TransfersSingleIdInputSchema),
    kind: "write",
  }),
);

const transfersClean = Command.make(
  "clean",
  {
    dryRun: dryRunOption,
    id: transferIdsOption.pipe(Flag.optional),
    json: jsonOption,
    output: outputOption,
  },
  ({ dryRun, id, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.sync(() => {
          const ids = Option.getOrUndefined(id);

          return ids === undefined || ids.length === 0 ? {} : { ids };
        }),
        json,
        schema: TransfersCleanInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("transfers clean", input, getOption(output));
      }

      const result = yield* withAuthedSdk(({ sdk }) => sdk.transfers.clean(input.ids));

      yield* writeOutput(result, getOption(output), (value) =>
        value.deleted_ids.length > 0
          ? translate("cli.transfers.command.cleaningDeleted", {
              ids: value.deleted_ids.join(", "),
            })
          : translate("cli.transfers.command.cleaningNone"),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersClean"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(TransfersCleanInputSchema),
    kind: "write",
  }),
);

const transfersReannounce = Command.make(
  "reannounce",
  {
    dryRun: dryRunOption,
    id: optionalTransferIdOption,
    json: jsonOption,
    output: outputOption,
  },
  ({ dryRun, id, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          id: requireFlag(getOption(id), "Provide `--id` or `--json` for `transfers reannounce`."),
        }),
        json,
        schema: TransfersSingleIdInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("transfers reannounce", input, getOption(output));
      }

      yield* withTerminalLoader(
        {
          message: translate("cli.transfers.command.reannouncing", { id: input.id }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.transfers.reannounce(input.id)),
      );

      yield* writeOutput({ id: input.id, reannounced: true }, getOption(output), (value) =>
        translate("cli.transfers.command.reannounced", { id: value.id }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersReannounce"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(TransfersSingleIdInputSchema),
    kind: "write",
  }),
);

const transfersWatch = Command.make(
  "watch",
  {
    fields: fieldsOption,
    id: transferIdOption,
    intervalSeconds: intervalSecondsOption,
    output: outputOption,
    timeoutSeconds: timeoutSecondsOption,
  },
  ({ fields, id, intervalSeconds, output, timeoutSeconds }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
      });

      const intervalMs =
        Math.max(
          1,
          Option.getOrElse(intervalSeconds, () => 2),
        ) * 1000;

      const timeoutMs =
        Math.max(
          1,
          Option.getOrElse(timeoutSeconds, () => 300),
        ) * 1000;

      const writeWatchOutput = (value: TransferWatchResult<Transfer>) =>
        writeReadOutput({
          command: "transfers watch",
          controls,
          renderTerminalValue: (terminalValue) =>
            [
              renderTransferWatchFinishedTerminal({
                id: terminalValue.transfer.id,
                status: terminalValue.transfer.status,
                timedOut: terminalValue.timedOut,
              }),
              "",
              renderTransfersTerminal({ transfers: [terminalValue.transfer] }),
            ].join("\n"),
          value,
        });

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.transfers.command.watching", { id }),
          output: controls.output,
        },
        watchTransfer({
          intervalMs,
          isTerminal: (transfer: Transfer) => isTerminalTransferStatus(transfer.status),
          onUpdate: (update) =>
            controls.outputMode === "ndjson" ? writeWatchOutput(update) : Effect.void,
          poll: withAuthedSdk(({ sdk }) => sdk.transfers.get(id)),
          timeoutMs,
        }),
      );

      if (controls.outputMode !== "ndjson") {
        yield* writeWatchOutput(result);
      }
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.transfersWatch"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: true,
    },
    kind: "read",
  }),
);

export const transfersCommand = Command.make("transfers", {}, () => Effect.void).pipe(
  Command.withSubcommands([
    transfersList,
    transfersAdd,
    transfersCancel,
    transfersRetry,
    transfersClean,
    transfersReannounce,
    transfersWatch,
  ]),
  Command.withDescription(translate("cli.metadata.transfers")),
);
