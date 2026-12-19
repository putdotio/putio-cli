import { Command, Flag } from "effect/cli";
import { DownloadLinksCreateInputSchema } from "@putdotio/sdk";
import type { FilesBulkSelection } from "@putdotio/sdk";
import type { Schema } from "effect";
import { Effect, Option, Predicate } from "effect";

import {
  CliCommandInputError,
  repeatedIntegerOption,
  dryRunOption,
  fieldsOption,
  getOption,
  jsonOption,
  outputOption,
  resolveMutationInput,
  resolveReadOutputControls,
  withAuthedSdk,
  writeDryRunPlan,
  writeReadOutput,
} from "../internal/command.js";
import { jsonInputSpecFromSchema, withCommandMetadata } from "../internal/command-specs.js";
import { translate } from "../i18n/index.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import { writeOutput } from "../internal/output-service.js";
import { renderDownloadLinksTerminal } from "../internal/terminal/download-links-terminal.js";

const cursorOption = Flag.String("cursor").pipe(Flag.optional);
const downloadLinksIdOption = Flag.Int("id");
const idsOption = repeatedIntegerOption("id");
const excludeIdsOption = repeatedIntegerOption("exclude-id");

export const toOptionalIds = (values: ReadonlyArray<number>) =>
  values.length > 0 ? values : undefined;

export { DownloadLinksCreateInputSchema } from "@putdotio/sdk";

export type DownloadLinksCreateInput = Schema.Schema.Type<typeof DownloadLinksCreateInputSchema>;

const selectionIds = (value: ReadonlyArray<number> | string | undefined) =>
  value === undefined || Predicate.isString(value) ? [] : value;

export const resolveDownloadLinksCreateInput = (
  input: DownloadLinksCreateInput,
): Effect.Effect<FilesBulkSelection, CliCommandInputError> => {
  const excludeIds = toOptionalIds(selectionIds(input.excludeIds));
  const ids = toOptionalIds(selectionIds(input.ids));

  if (ids !== undefined) {
    return Effect.succeed({ cursor: input.cursor, excludeIds, ids });
  }

  return input.cursor
    ? Effect.succeed({ cursor: input.cursor, excludeIds, ids })
    : Effect.fail(
        new CliCommandInputError({
          message: "Provide at least one --id or a --cursor to create download links.",
        }),
      );
};

const downloadLinksCreate = Command.make(
  "create",
  {
    cursor: cursorOption,
    dryRun: dryRunOption,
    excludeIds: excludeIdsOption,
    ids: idsOption,
    json: jsonOption,
    output: outputOption,
  },
  ({ cursor, dryRun, excludeIds, ids, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: resolveDownloadLinksCreateInput({
          cursor: Option.getOrUndefined(cursor),
          excludeIds: toOptionalIds(excludeIds),
          ids: toOptionalIds(ids),
        }),
        json,
        schema: DownloadLinksCreateInputSchema,
      }).pipe(Effect.flatMap(resolveDownloadLinksCreateInput));

      if (dryRun) {
        return yield* writeDryRunPlan("download-links create", input, getOption(output));
      }

      const result = yield* withTerminalLoader(
        {
          message: "Creating download-links job...",
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.downloadLinks.create(input)),
      );

      yield* writeOutput(
        result,
        getOption(output),
        (value) => `download-links job id: ${value.id}`,
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.downloadLinksCreate"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(DownloadLinksCreateInputSchema, [
      "Provide at least one ids entry or a cursor value.",
    ]),
    kind: "write",
  }),
);

const downloadLinksGet = Command.make(
  "get",
  {
    fields: fieldsOption,
    id: downloadLinksIdOption,
    output: outputOption,
  },
  ({ fields, id, output }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
      });

      const result = yield* withTerminalLoader(
        {
          message: `Loading download-links job ${id}...`,
          output: controls.output,
        },
        withAuthedSdk(({ sdk }) => sdk.downloadLinks.get(id)),
      );

      yield* writeReadOutput({
        command: "download-links get",
        controls,
        renderTerminalValue: renderDownloadLinksTerminal,
        value: result,
      });
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.downloadLinksGet"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "read",
  }),
);

export const downloadLinksCommand = Command.make("download-links", {}, () => Effect.void).pipe(
  Command.withSubcommands([downloadLinksCreate, downloadLinksGet]),
  Command.withDescription(translate("cli.metadata.downloadLinks")),
);
