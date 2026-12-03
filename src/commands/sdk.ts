import { Command } from "effect/cli";
import { Console, Effect, Option, Schema } from "effect";

import { translate } from "../i18n/index.js";
import {
  defineBooleanOption,
  defineTextOption,
  dryRunOption,
  getOption,
  jsonOption,
  outputOption,
  requireFlag,
  resolveMutationInput,
  withAuthedSdk,
  writeDryRunPlan,
  CliCommandInputError,
  checkCommandInput,
  NonBlankStringSchema,
} from "../internal/command.js";
import { dryRunFlag, jsonFlag, outputFlag } from "../internal/command-specs.js";
import type { JsonInputSpec, CommandSpec } from "../internal/command-specs.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import {
  redactSensitiveStructuredValues,
  renderJson,
  writeOutput,
} from "../internal/output-service.js";
import { sdk } from "../internal/sdk.js";
import {
  decodeSdkOperationArgs,
  fillMissingDownloadToken,
  setDownloadToken,
} from "../internal/sdk-operation-args.js";
import {
  invokeSdkOperation,
  listSdkOperations,
  normalizeSdkOperationResult,
  resolveSdkOperation,
} from "../internal/sdk-operations.js";

const DOWNLOAD_TOKEN_PLACEHOLDER = "[account download token]";

const SdkCallInputSchema = Schema.Struct({
  args: Schema.optional(Schema.Array(Schema.Json)),
  operation: NonBlankStringSchema,
});

type SdkCallInput = Schema.Schema.Type<typeof SdkCallInputSchema>;

const argsConfig = defineTextOption("args", {
  defaultValue: "[]",
  description: "JSON array of positional arguments passed to the SDK function.",
});

const executeConfig = defineBooleanOption("execute", {
  defaultValue: false,
  description: "Explicitly execute the selected SDK operation.",
});

const operationConfig = defineTextOption("operation", {
  description: "Dot-separated SDK function path, for example files.get.",
  optional: true,
});

const argsOption = argsConfig.option;
const executeOption = executeConfig.option;
const operationOption = operationConfig.option;

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));

const parseSdkArguments = (raw: string) =>
  Effect.suspend(() =>
    Option.match(decodeJsonText(raw), {
      onNone: () =>
        Effect.fail(
          new CliCommandInputError({
            message: "Expected `sdk call --args` to contain valid JSON.",
          }),
        ),
      onSome: (parsed) =>
        Effect.fromOption(
          decodeJsonArray(parsed),
          () =>
            new CliCommandInputError({
              message: "Expected `sdk call --args` to contain a JSON array.",
            }),
        ),
    }),
  );

const resolveExecutionMode = (dryRun: boolean, execute: boolean) =>
  dryRun === execute
    ? Effect.fail(
        new CliCommandInputError({
          message: "Choose exactly one of `sdk call --dry-run` or `sdk call --execute`.",
        }),
      )
    : Effect.succeed(dryRun ? ("dry-run" as const) : ("execute" as const));

const resolveInput = (input: SdkCallInput) => ({
  args: input.args ?? [],
  operation: input.operation,
});

const renderSdkCatalogTerminal = (catalog: ReturnType<typeof listSdkOperations>) => {
  const supported = catalog.operations.map((operation) => `  ${operation}`);

  const unsupported = catalog.unsupported.map(
    ({ operation, reason }) => `  ${operation} — ${reason}`,
  );

  return [
    `JSON-callable SDK operations (${catalog.operations.length})`,
    ...supported,
    "",
    `Unsupported SDK operations (${catalog.unsupported.length})`,
    ...unsupported,
  ].join("\n");
};

const sdkList = Command.make("list", { output: outputOption }, ({ output }) =>
  writeOutput(listSdkOperations(sdk), getOption(output), renderSdkCatalogTerminal),
);

const sdkCall = Command.make(
  "call",
  {
    args: argsOption,
    dryRun: dryRunOption,
    execute: executeOption,
    json: jsonOption,
    operation: operationOption,
    output: outputOption,
  },
  ({ args, dryRun, execute, json, operation, output }) =>
    Effect.gen(function* () {
      const mode = yield* resolveExecutionMode(dryRun, execute);

      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          args: parseSdkArguments(args),
          operation: requireFlag(
            getOption(operation),
            "Provide `sdk call --operation` or `sdk call --json`.",
          ),
        }),
        json,
        schema: SdkCallInputSchema,
      }).pipe(Effect.map(resolveInput));

      yield* checkCommandInput(() => resolveSdkOperation(sdk, input.operation));

      const filledArgs = fillMissingDownloadToken(
        input.operation,
        input.args,
        DOWNLOAD_TOKEN_PLACEHOLDER,
      );

      const operationArgs = yield* decodeSdkOperationArgs(
        input.operation,
        filledArgs ?? input.args,
      );

      if (mode === "dry-run") {
        return yield* writeDryRunPlan(
          "sdk call",
          {
            args: redactSensitiveStructuredValues(operationArgs),
            operation: input.operation,
          },
          getOption(output),
        );
      }

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.sdk.command.calling", { operation: input.operation }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk: authedSdk }) =>
          filledArgs === undefined
            ? invokeSdkOperation(authedSdk, input.operation, operationArgs)
            : Effect.flatMap(
                authedSdk.account.getInfo({ download_token: 1 }),
                ({ download_token: downloadToken }) =>
                  invokeSdkOperation(
                    authedSdk,
                    input.operation,
                    setDownloadToken(operationArgs, downloadToken) ?? operationArgs,
                  ),
              ),
        ),
      );

      const normalized = yield* checkCommandInput(() =>
        normalizeSdkOperationResult(input.operation, result),
      );

      yield* writeOutput(
        {
          operation: input.operation,
          result: redactSensitiveStructuredValues(normalized),
        },
        getOption(output),
        (value) => `${value.operation}\n${renderJson(value.result)}`,
      );
    }),
);

export const sdkCommand = Command.make("sdk", {}, () =>
  Console.log(translate("cli.sdk.chooseSubcommand")),
).pipe(Command.withSubcommands([sdkList, sdkCall]));

const sdkCallJsonInputSpec = {
  kind: "object",
  properties: [
    {
      name: "args",
      required: false,
      schema: { kind: "array", items: { kind: "json" } },
    },
    {
      name: "operation",
      required: true,
      schema: { kind: "string" },
    },
  ],
  rules: [
    "`operation` must be an own, JSON-callable SDK function path returned by `sdk list`.",
    "`args` must match the operation's positional input schema; a mismatch fails before any request.",
    "Exactly one of `--dry-run` or `--execute` is required.",
  ],
} satisfies JsonInputSpec;

export const sdkCommandSpecs = [
  {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    command: "sdk list",
    input: { flags: [outputFlag()] },
    kind: "utility",
    purpose: translate("cli.metadata.sdkList"),
  },
  {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    command: "sdk call",
    input: {
      flags: [
        argsConfig.flag,
        dryRunFlag(),
        executeConfig.flag,
        jsonFlag(),
        operationConfig.flag,
        outputFlag(),
      ],
      json: sdkCallJsonInputSpec,
    },
    kind: "write",
    purpose: translate("cli.metadata.sdkCall"),
  },
] satisfies ReadonlyArray<CommandSpec>;
