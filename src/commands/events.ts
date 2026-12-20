import { Command, Flag } from "effect/cli";
import { Effect, Option } from "effect";

import {
  fieldsOption,
  getOption,
  outputOption,
  resolveReadOutputControls,
  withAuthedSdk,
  writeReadOutput,
} from "../internal/command.js";
import { withCommandMetadata } from "../internal/command-specs.js";
import { translate } from "../i18n/index.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import { renderEventsTerminal } from "../internal/terminal/events-terminal.js";

const beforeOption = Flag.Int("before").pipe(Flag.optional);
const perPageOption = Flag.Int("per-page").pipe(Flag.optional);

const eventTypeChoices = [
  "file_shared",
  "upload",
  "file_from_rss_deleted_for_space",
  "transfer_completed",
  "transfer_error",
  "transfer_from_rss_error",
  "transfer_callback_error",
  "private_torrent_pin",
  "rss_filter_paused",
  "voucher",
  "zip_created",
] as const;

const eventTypeOption = Flag.Literals("type", eventTypeChoices).pipe(Flag.optional);

export const filterEventsByType = <
  A extends {
    readonly type: string;
  },
>(
  events: ReadonlyArray<A>,
  expectedType: string | undefined,
) => events.filter((event) => (expectedType ? event.type === expectedType : true));

const eventsList = Command.make(
  "list",
  {
    before: beforeOption,
    fields: fieldsOption,
    output: outputOption,
    perPage: perPageOption,
    type: eventTypeOption,
  },
  ({ before, fields, output, perPage, type }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
      });

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.events.command.loading"),
          output: controls.output,
        },
        withAuthedSdk(({ sdk }) =>
          sdk.events.list({
            before: Option.getOrUndefined(before),
            per_page: Option.getOrElse(perPage, () => 20),
          }),
        ).pipe(
          Effect.map((value) => ({
            ...value,
            events: filterEventsByType(value.events, Option.getOrUndefined(type)),
          })),
        ),
      );

      yield* writeReadOutput({
        command: "events list",
        controls,
        renderTerminalValue: renderEventsTerminal,
        value: result,
      });
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.eventsList"), {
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

export const eventsCommand = Command.make("events", {}, () => Effect.void).pipe(
  Command.withSubcommands([eventsList]),
  Command.withDescription(translate("cli.metadata.events")),
);
