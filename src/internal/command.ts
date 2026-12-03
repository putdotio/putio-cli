import { DEFAULT_PUTIO_API_BASE_URL, DEFAULT_PUTIO_UPLOAD_BASE_URL } from "@putdotio/sdk";
import { Flag } from "effect/cli";
import { Data, Effect, Option, Predicate, Schema, SchemaIssue } from "effect";

import type { ResolvedAuthState } from "./state.js";
import {
  booleanFlag,
  enumFlag,
  integerFlag,
  repeatedIntegerFlag,
  repeatedStringFlag,
  stringFlag,
} from "./command-specs.js";
import type { CommandOption } from "./command-specs.js";
import {
  isStructuredOutputMode,
  normalizeOutputMode,
  renderJson,
  writeOutput,
} from "./output-service.js";
import type { OutputMode, RequestedOutputMode } from "./output-service.js";
import { resolveCliRuntimeConfig } from "./config.js";
import { ENV_UPLOAD_BASE_URL } from "./env.js";
import { CliRuntime } from "./runtime.js";
import type { sdk } from "./sdk.js";
import { CliSdk } from "./sdk.js";
import { resolveAuthState } from "./state.js";

export const outputOption = Flag.Literals("output", ["json", "text", "ndjson"] as const).pipe(
  Flag.optional,
);

export const dryRunOption = Flag.Boolean("dry-run").pipe(Flag.withDefault(false));
export const fieldsOption = Flag.String("fields").pipe(Flag.optional);
export const jsonOption = Flag.String("json").pipe(Flag.optional);
export const pageAllOption = Flag.Boolean("page-all").pipe(Flag.withDefault(false));

export const defineBooleanOption = (
  name: string,
  options: {
    readonly defaultValue?: boolean;
    readonly description?: string;
  } = {},
) => {
  const option =
    options.defaultValue === undefined
      ? Flag.Boolean(name)
      : Flag.Boolean(name).pipe(Flag.withDefault(options.defaultValue));

  return {
    flag: booleanFlag(name, options),
    option,
  };
};

export function defineIntegerOption(
  name: string,
  options: {
    readonly description?: string;
    readonly optional: true;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<Option.Option<number>>;
};
export function defineIntegerOption(
  name: string,
  options?: {
    readonly description?: string;
    readonly optional?: false;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<number>;
};
export function defineIntegerOption(
  name: string,
  options: {
    readonly description?: string;
    readonly optional?: boolean;
    readonly required?: boolean;
  } = {},
) {
  const flag = integerFlag(name, {
    description: options.description,
    required: options.required ?? options.optional !== true,
  });

  return options.optional === true
    ? {
        flag,
        option: Flag.Int(name).pipe(Flag.optional),
      }
    : {
        flag,
        option: Flag.Int(name),
      };
}

export function defineTextOption(
  name: string,
  options: {
    readonly defaultValue: string;
    readonly description?: string;
    readonly optional?: false;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<string>;
};
export function defineTextOption(
  name: string,
  options: {
    readonly defaultValue?: undefined;
    readonly description?: string;
    readonly optional: true;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<Option.Option<string>>;
};
export function defineTextOption(
  name: string,
  options?: {
    readonly defaultValue?: undefined;
    readonly description?: string;
    readonly optional?: false;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<string>;
};
export function defineTextOption(
  name: string,
  options: {
    readonly defaultValue?: string;
    readonly description?: string;
    readonly optional?: boolean;
    readonly required?: boolean;
  } = {},
) {
  const flag = stringFlag(name, {
    defaultValue: options.defaultValue,
    description: options.description,
    required: options.required ?? (options.defaultValue === undefined && options.optional !== true),
  });

  if (options.defaultValue !== undefined) {
    return {
      flag,
      option: Flag.String(name).pipe(Flag.withDefault(options.defaultValue)),
    };
  }

  return options.optional === true
    ? {
        flag,
        option: Flag.String(name).pipe(Flag.optional),
      }
    : {
        flag,
        option: Flag.String(name),
      };
}

export function defineChoiceOption<const A extends ReadonlyArray<string>>(
  name: string,
  choices: A,
  options: {
    readonly description?: string;
    readonly optional: true;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<Option.Option<A[number]>>;
};
export function defineChoiceOption<const A extends ReadonlyArray<string>>(
  name: string,
  choices: A,
  options?: {
    readonly description?: string;
    readonly optional?: false;
    readonly required?: boolean;
  },
): {
  readonly flag: CommandOption;
  readonly option: Flag.Flag<A[number]>;
};
export function defineChoiceOption<const A extends ReadonlyArray<string>>(
  name: string,
  choices: A,
  options: {
    readonly description?: string;
    readonly optional?: boolean;
    readonly required?: boolean;
  } = {},
) {
  const flag = enumFlag(name, choices, {
    description: options.description,
    required: options.required ?? options.optional !== true,
  });

  return options.optional === true
    ? {
        flag,
        option: Flag.Literals(name, choices).pipe(Flag.optional),
      }
    : {
        flag,
        option: Flag.Literals(name, choices),
      };
}

export const getOption = <A>(option: Option.Option<A>) => Option.getOrUndefined(option);

export const NonBlankStringSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.trim().length > 0 ? undefined : "Expected a non-empty string",
  ),
);

export const IdSchema = Schema.Int.check(Schema.isGreaterThan(0));
export const ParentIdSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const NonEmptyIdsSchema = Schema.Array(IdSchema).check(Schema.isNonEmpty());

export class CliCommandInputError extends Data.TaggedError("CliCommandInputError")<{
  readonly message: string;
}> {}

type ReadOutputControls = {
  readonly output: RequestedOutputMode;
  readonly outputMode: OutputMode;
  readonly pageAll: boolean;
  readonly requestedFields: ReadonlyArray<string> | undefined;
};

const PATH_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e/iu;
const QUERY_OR_FRAGMENT_PATTERN = /[?#]/u;
const TOP_LEVEL_FIELD_PATTERN = /^[A-Za-z0-9_-]+$/u;
const MAX_CURSOR_PAGES = 1000;
const MAX_CURSOR_ITEMS = 100_000;

const isControlCodePoint = (codePoint: number | undefined) =>
  codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f);

const hasControlCharacters = (value: string) =>
  Array.from(value, (character) => character.codePointAt(0)).some(isControlCodePoint);

const inputError = (message: string) => Effect.fail(new CliCommandInputError({ message }));

const validateSafeString = (input: {
  readonly allowPathTraversal?: boolean;
  readonly allowQueryOrFragment?: boolean;
  readonly label: string;
  readonly pattern?: RegExp;
  readonly patternMessage?: string;
  readonly value: string;
}): Effect.Effect<string, CliCommandInputError> => {
  if (hasControlCharacters(input.value)) {
    return inputError(`${input.label} cannot contain control characters.`);
  }

  if (input.allowPathTraversal !== true && PATH_TRAVERSAL_PATTERN.test(input.value)) {
    return inputError(
      `${input.label} cannot contain path traversal segments like \`../\` or \`%2e\`.`,
    );
  }

  if (input.allowQueryOrFragment !== true && QUERY_OR_FRAGMENT_PATTERN.test(input.value)) {
    return inputError(`${input.label} cannot include \`?\` or \`#\` fragments.`);
  }

  if (input.pattern && !input.pattern.test(input.value)) {
    return inputError(input.patternMessage ?? `${input.label} is invalid.`);
  }

  return Effect.succeed(input.value);
};

export const validateResourceIdentifier = (label: string, value: string) =>
  validateSafeString({
    label,
    value,
  });

export const validateNameLikeInput = (label: string, value: string) =>
  validateSafeString({
    allowQueryOrFragment: true,
    label,
    value,
  });

export const validateLocalPathInput = (label: string, value: string) =>
  validateSafeString({
    allowPathTraversal: true,
    allowQueryOrFragment: true,
    label,
    value,
  });

export const requireFlag = <A>(
  value: A | undefined,
  message: string,
): Effect.Effect<A, CliCommandInputError> =>
  value === undefined ? inputError(message) : Effect.succeed(value);

export const requireText = (value: string | undefined, message: string) =>
  value === undefined || value.trim().length === 0 ? inputError(message) : Effect.succeed(value);

export const requireEntries = <A>(values: ReadonlyArray<A>, message: string) =>
  values.length === 0 ? inputError(message) : Effect.succeed(values);

export const decodeIntegerArgument = (
  schema: Schema.Codec<number>,
  value: number | undefined,
  message: string,
) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() => new CliCommandInputError({ message })),
  );

const parseRequestedFields = Effect.fnUntraced(function* (raw: string) {
  const parts = raw.split(",").map((part) => part.trim());

  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    return yield* inputError(
      "Expected `--fields` to be a comma-separated list of top-level field names.",
    );
  }

  const fields = yield* Effect.forEach(parts, (part, index) =>
    validateSafeString({
      label: `\`--fields\` selector #${index + 1}`,
      pattern: TOP_LEVEL_FIELD_PATTERN,
      patternMessage: `\`--fields\` selector #${index + 1} only accepts top-level field names without dots, brackets, or slashes.`,
      value: part,
    }),
  );

  return [...new Set(fields)];
});

const renderFieldList = (fields: ReadonlyArray<string>) =>
  fields.map((field) => `\`${field}\``).join(", ");

const readCursor = <A extends Record<string, unknown>>(value: A) => {
  const cursor = value.cursor;

  return Predicate.isString(cursor) && cursor.length > 0 ? cursor : null;
};

const readPageItems = <A extends Record<string, unknown>>(
  value: A,
  itemKey: string,
  command: string,
): Effect.Effect<ReadonlyArray<unknown>, CliCommandInputError> => {
  const items = value[itemKey];

  return Array.isArray(items)
    ? Effect.succeed(items)
    : inputError(`Expected \`${command}\` responses to include an array at \`${itemKey}\`.`);
};

const assertCursorPageBudget = (input: {
  readonly command: string;
  readonly itemCount: number;
  readonly pageCount: number;
}) => {
  if (input.pageCount > MAX_CURSOR_PAGES) {
    return inputError(`\`${input.command}\` pagination exceeded ${MAX_CURSOR_PAGES} pages.`);
  }

  if (input.itemCount > MAX_CURSOR_ITEMS) {
    return inputError(`\`${input.command}\` pagination exceeded ${MAX_CURSOR_ITEMS} items.`);
  }

  return Effect.void;
};

const repeatedCursor = (command: string) =>
  inputError(`\`${command}\` pagination returned a repeated cursor.`);

const assertCursorNotSeen = (input: {
  readonly command: string;
  readonly cursor: string;
  readonly seenCursors: Set<string>;
}) =>
  Effect.suspend(() => {
    if (input.seenCursors.has(input.cursor)) {
      return repeatedCursor(input.command);
    }

    input.seenCursors.add(input.cursor);

    return Effect.void;
  });

const assertCursorNotRepeated = (input: {
  readonly command: string;
  readonly cursor: string | null;
  readonly seenCursors: Set<string>;
}) =>
  input.cursor !== null && input.seenCursors.has(input.cursor)
    ? repeatedCursor(input.command)
    : Effect.void;

const integerPattern = /^-?\d+$/;

export const parseRepeatedIntegers = (
  values: ReadonlyArray<string>,
): Option.Option<ReadonlyArray<number>> => {
  const parsed: Array<number> = [];

  for (const value of values) {
    if (!integerPattern.test(value)) {
      return Option.none();
    }

    parsed.push(Number.parseInt(value, 10));
  }

  return Option.some(parsed);
};

const parseRepeatedIntegerOption = (name: string) =>
  Flag.String(name).pipe(
    Flag.atLeast(0),
    Flag.filterMap(parseRepeatedIntegers, () => `Expected \`--${name}\` values to be integers.`),
  );

export const defineRepeatedIntegerOption = (
  name: string,
  options: {
    readonly description?: string;
    readonly required?: boolean;
  } = {},
) => ({
  flag: repeatedIntegerFlag(name, options),
  option: parseRepeatedIntegerOption(name),
});

export const defineRepeatedTextOption = (
  name: string,
  options: {
    readonly description?: string;
    readonly required?: boolean;
  } = {},
) => ({
  flag: repeatedStringFlag(name, options),
  option: Flag.String(name).pipe(Flag.atLeast(0)),
});

const formatSchemaIssue = SchemaIssue.makeFormatterDefault();

const describeIssue = (error: Schema.SchemaError) =>
  formatSchemaIssue(error.issue).replaceAll(/\n\s*/gu, " ");

export const checkCommandInput = <A>(check: () => A) =>
  Effect.try({
    try: check,
    catch: (error) =>
      error instanceof CliCommandInputError
        ? error
        : new CliCommandInputError({ message: "Unable to resolve the command input." }),
  });

export const decodeJsonOption = <A, I>(schema: Schema.Codec<A, I>, raw: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(raw).pipe(
    Effect.mapError(
      () =>
        new CliCommandInputError({
          message: "Expected `--json` to contain valid JSON.",
        }),
    ),
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(
          (error) =>
            new CliCommandInputError({
              message: `Expected \`--json\` to match the command input schema: ${describeIssue(error)}`,
            }),
        ),
      ),
    ),
  );

const decodeFlagInput = <A, I>(schema: Schema.Codec<A, I>, value: I) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      (error) =>
        new CliCommandInputError({
          message: `Expected the command flags to match the command input schema: ${describeIssue(error)}`,
        }),
    ),
  );

export const resolveMutationInput = <A, I, R>(input: {
  readonly fromFlags: Effect.Effect<NoInfer<I>, CliCommandInputError, R>;
  readonly schema: Schema.Codec<A, I>;
  readonly json: Option.Option<string>;
}): Effect.Effect<A, CliCommandInputError, R> =>
  Option.match(input.json, {
    onNone: () => Effect.flatMap(input.fromFlags, (value) => decodeFlagInput(input.schema, value)),
    onSome: (raw) => decodeJsonOption(input.schema, raw),
  });

export const resolveReadOutputControls = (input: {
  readonly fields: Option.Option<string>;
  readonly output: RequestedOutputMode;
  readonly pageAll?: boolean;
}) =>
  Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const outputMode = normalizeOutputMode(input.output, runtime.isInteractiveTerminal);

    const requestedFields = Option.isSome(input.fields)
      ? yield* parseRequestedFields(input.fields.value)
      : undefined;

    if (requestedFields && !isStructuredOutputMode(outputMode)) {
      return yield* inputError(
        "`--fields` requires structured output (`--output json` or `--output ndjson`).",
      );
    }

    if (input.pageAll === true && !isStructuredOutputMode(outputMode)) {
      return yield* inputError(
        "`--page-all` requires structured output (`--output json` or `--output ndjson`).",
      );
    }

    return {
      output: input.output,
      outputMode,
      pageAll: input.pageAll ?? false,
      requestedFields,
    } satisfies ReadOutputControls;
  });

export const selectTopLevelFields = <A extends Record<string, unknown>>(input: {
  readonly command: string;
  readonly requestedFields: ReadonlyArray<string> | undefined;
  readonly value: A;
}) => {
  if (input.requestedFields === undefined) {
    return Effect.succeed(input.value);
  }

  const unknownFields = input.requestedFields.filter((field) => !Object.hasOwn(input.value, field));

  if (unknownFields.length > 0) {
    const validFields = Object.keys(input.value).sort((left, right) => left.localeCompare(right));

    return inputError(
      [
        `Unknown \`--fields\` value for \`${input.command}\`: ${renderFieldList(unknownFields)}.`,
        `Valid top-level fields: ${renderFieldList(validFields)}.`,
      ].join(" "),
    );
  }

  return Effect.succeed(
    Object.fromEntries(input.requestedFields.map((field) => [field, input.value[field]])),
  );
};

export const collectAllCursorPages = <A extends Record<string, unknown>, E, R>(input: {
  readonly command: string;
  readonly initial: A;
  readonly itemKey: string;
  readonly pageAll: boolean;
  readonly continueWithCursor: (cursor: string) => Effect.Effect<A, E, R>;
}) =>
  Effect.gen(function* () {
    if (!input.pageAll) {
      return input.initial;
    }

    const collectedItems = [...(yield* readPageItems(input.initial, input.itemKey, input.command))];

    const seenCursors = new Set<string>();
    let cursor = readCursor(input.initial);
    let pageCount = 1;

    yield* assertCursorPageBudget({
      command: input.command,
      itemCount: collectedItems.length,
      pageCount,
    });

    while (cursor !== null) {
      const currentCursor = cursor;
      yield* assertCursorNotSeen({
        command: input.command,
        cursor: currentCursor,
        seenCursors,
      });

      const nextPage = yield* input.continueWithCursor(currentCursor);
      const nextCursor = readCursor(nextPage);
      yield* assertCursorNotRepeated({
        command: input.command,
        cursor: nextCursor,
        seenCursors,
      });

      const pageItems = yield* readPageItems(nextPage, input.itemKey, input.command);

      pageCount += 1;
      collectedItems.push(...pageItems);
      yield* assertCursorPageBudget({
        command: input.command,
        itemCount: collectedItems.length,
        pageCount,
      });
      cursor = nextCursor;
    }

    const collected: A = {
      ...input.initial,
      [input.itemKey]: collectedItems,
    };

    if (!Object.hasOwn(input.initial, "cursor")) {
      return collected;
    }

    const exhausted: A = { ...collected, cursor: null };

    return exhausted;
  });

export const writeReadOutput = <A extends Record<string, unknown>>(input: {
  readonly command: string;
  readonly output: RequestedOutputMode;
  readonly outputMode: OutputMode;
  readonly renderTerminalValue: (value: A) => string;
  readonly requestedFields: ReadonlyArray<string> | undefined;
  readonly value: A;
}) =>
  Effect.gen(function* () {
    if (isStructuredOutputMode(input.outputMode)) {
      const selectedValue = yield* selectTopLevelFields({
        command: input.command,
        requestedFields: input.requestedFields,
        value: input.value,
      });

      return yield* writeOutput(selectedValue, input.output, renderJson);
    }

    return yield* writeOutput(input.value, input.output, input.renderTerminalValue);
  });

export const writeReadPages = <A extends Record<string, unknown>, E, R>(input: {
  readonly command: string;
  readonly controls: ReadOutputControls;
  readonly continueWithCursor?: (cursor: string) => Effect.Effect<A, E, R>;
  readonly initial: A;
  readonly itemKey?: string;
  readonly renderTerminalValue: (value: A) => string;
}) =>
  Effect.gen(function* () {
    if (input.controls.outputMode !== "ndjson") {
      const value =
        input.controls.pageAll && input.itemKey && input.continueWithCursor
          ? yield* collectAllCursorPages({
              command: input.command,
              continueWithCursor: input.continueWithCursor,
              initial: input.initial,
              itemKey: input.itemKey,
              pageAll: true,
            })
          : input.initial;

      return yield* writeReadOutput({
        command: input.command,
        output: input.controls.output,
        outputMode: input.controls.outputMode,
        renderTerminalValue: input.renderTerminalValue,
        requestedFields: input.controls.requestedFields,
        value,
      });
    }

    let current = input.initial;
    const seenCursors = new Set<string>();
    let pageCount = 1;
    let streamedItemCount = 0;

    while (true) {
      if (input.itemKey) {
        const itemKey = input.itemKey;
        streamedItemCount += (yield* readPageItems(current, itemKey, input.command)).length;
        yield* assertCursorPageBudget({
          command: input.command,
          itemCount: streamedItemCount,
          pageCount,
        });
      }

      const selectedValue = yield* selectTopLevelFields({
        command: input.command,
        requestedFields: input.controls.requestedFields,
        value: current,
      });

      yield* writeOutput(selectedValue, input.controls.output, renderJson);

      if (!input.controls.pageAll || !input.continueWithCursor || !input.itemKey) {
        return;
      }

      const cursor = readCursor(current);

      if (cursor === null) {
        return;
      }

      yield* assertCursorNotSeen({
        command: input.command,
        cursor,
        seenCursors,
      });

      const nextPage = yield* input.continueWithCursor(cursor);
      yield* assertCursorNotRepeated({
        command: input.command,
        cursor: readCursor(nextPage),
        seenCursors,
      });
      current = nextPage;
      pageCount += 1;
    }
  });

type DryRunPlan<A> = {
  readonly command: string;
  readonly dryRun: true;
  readonly request: A;
};

const renderDryRunPlanTerminal = <A>(value: DryRunPlan<A>) =>
  [`Dry run: ${value.command}`, "No API call was made.", "", renderJson(value.request)].join("\n");

export const writeDryRunPlan = <A>(command: string, request: A, output: RequestedOutputMode) =>
  writeOutput(
    {
      command,
      dryRun: true as const,
      request,
    },
    output,
    renderDryRunPlanTerminal,
  );

type AuthedSdkProgram<A, E, R> = (context: {
  readonly auth: ResolvedAuthState;
  readonly sdk: typeof sdk;
}) => Effect.Effect<A, E, R>;

const provideAuthedSdk = <A, E, R>(
  auth: ResolvedAuthState,
  uploadBaseUrl: string | undefined,
  program: AuthedSdkProgram<A, E, R>,
) =>
  Effect.flatMap(CliSdk, (cliSdk) =>
    cliSdk.provide(
      {
        token: auth.token,
        apiBaseUrl: auth.apiBaseUrl,
        uploadBaseUrl,
      },
      program({
        auth,
        sdk: cliSdk.client,
      }),
    ),
  );

export const withAuthedSdk = <A, E, R>(program: AuthedSdkProgram<A, E, R>) =>
  Effect.flatMap(resolveAuthState(), (auth) => provideAuthedSdk(auth, undefined, program));

const isDefaultApiBaseUrl = (apiBaseUrl: string) =>
  URL.canParse(apiBaseUrl) && new URL(apiBaseUrl).href === new URL(DEFAULT_PUTIO_API_BASE_URL).href;

export const withAuthedUploadSdk = <A, E, R>(program: AuthedSdkProgram<A, E, R>) =>
  Effect.gen(function* () {
    const auth = yield* resolveAuthState();

    const runtime = yield* resolveCliRuntimeConfig;

    const uploadBaseUrl =
      runtime.uploadBaseUrl ??
      (isDefaultApiBaseUrl(auth.apiBaseUrl) ? DEFAULT_PUTIO_UPLOAD_BASE_URL : undefined);

    if (uploadBaseUrl === undefined) {
      return yield* new CliCommandInputError({
        message: `Set ${ENV_UPLOAD_BASE_URL} to upload while the API base URL is ${auth.apiBaseUrl}.`,
      });
    }

    return yield* provideAuthedSdk(auth, uploadBaseUrl, program);
  });
