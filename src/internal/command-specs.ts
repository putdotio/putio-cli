import { Context, Match, Option, Predicate, Schema, SchemaAST } from "effect";
import { Command, CommandSpec, Flag } from "effect/cli";

const OutputModeSchema = Schema.Literals(["json", "text", "ndjson"] as const);

const InternalRendererSchema = Schema.Literals(["json", "terminal", "ndjson"] as const);

const CommandKindSchema = Schema.Literals(["utility", "auth", "read", "write"] as const);

type CommandKind = Schema.Schema.Type<typeof CommandKindSchema>;

const CommandOptionTypeSchema = Schema.Literals(["string", "integer", "boolean", "enum"] as const);

const JsonPrimitiveKindSchema = Schema.Literals([
  "string",
  "integer",
  "boolean",
  "null",
  "json",
] as const);

const JsonScalarSchema = Schema.Struct({
  kind: JsonPrimitiveKindSchema,
});

const JsonEnumValueSchema = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
] as const);

export type JsonInputSpec =
  | {
      readonly kind: "string" | "integer" | "boolean" | "null" | "json";
    }
  | {
      readonly kind: "enum";
      readonly values: ReadonlyArray<string | number | boolean | null>;
    }
  | {
      readonly kind: "array";
      readonly items: JsonInputSpec;
    }
  | {
      readonly kind: "object";
      readonly properties: ReadonlyArray<JsonProperty>;
      readonly rules?: ReadonlyArray<string>;
    };

type JsonProperty = {
  readonly name: string;
  readonly required: boolean;
  readonly schema: JsonInputSpec;
};

const JsonPropertySchema: Schema.Codec<JsonProperty> = Schema.Struct({
  name: Schema.NonEmptyString,
  required: Schema.Boolean,
  schema: Schema.suspend((): Schema.Codec<JsonInputSpec> => JsonInputSpecSchema),
});

const JsonObjectSchema = Schema.Struct({
  kind: Schema.Literal("object"),
  properties: Schema.Array(JsonPropertySchema),
  rules: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});

const JsonArraySchema = Schema.Struct({
  kind: Schema.Literal("array"),
  items: Schema.suspend((): Schema.Codec<JsonInputSpec> => JsonInputSpecSchema),
});

const JsonEnumSchema = Schema.Struct({
  kind: Schema.Literal("enum"),
  values: Schema.Array(JsonEnumValueSchema),
});

const JsonInputSpecSchema: Schema.Codec<JsonInputSpec> = Schema.Union([
  JsonScalarSchema,
  JsonEnumSchema,
  JsonObjectSchema,
  JsonArraySchema,
] as const);

const CommandOptionSchema = Schema.Struct({
  choices: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  defaultValue: Schema.optional(
    Schema.Union([Schema.NonEmptyString, Schema.Finite, Schema.Boolean] as const),
  ),
  description: Schema.optional(Schema.NonEmptyString),
  name: Schema.NonEmptyString,
  repeated: Schema.Boolean,
  required: Schema.Boolean,
  type: CommandOptionTypeSchema,
});

const CommandArgumentSchema = Schema.Struct({
  choices: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  description: Schema.optional(Schema.NonEmptyString),
  name: Schema.NonEmptyString,
  required: Schema.Boolean,
  type: CommandOptionTypeSchema,
});

const CommandInputSchema = Schema.Struct({
  arguments: Schema.optional(Schema.Array(CommandArgumentSchema)),
  flags: Schema.Array(CommandOptionSchema),
  json: Schema.optional(JsonInputSpecSchema),
});

const CommandCapabilitiesSchema = Schema.Struct({
  dryRun: Schema.Boolean,
  fieldSelection: Schema.Boolean,
  rawJsonInput: Schema.Boolean,
  streaming: Schema.Boolean,
});

const CommandAuthSchema = Schema.Struct({
  required: Schema.Boolean,
});

export const CommandDescriptorSchema = Schema.Struct({
  auth: CommandAuthSchema,
  capabilities: CommandCapabilitiesSchema,
  command: Schema.NonEmptyString,
  input: CommandInputSchema,
  kind: CommandKindSchema,
  purpose: Schema.NonEmptyString,
});

export const CliOutputContractSchema = Schema.Struct({
  defaultInteractive: Schema.Literal("text"),
  defaultNonInteractive: Schema.Literal("json"),
  internalRenderers: Schema.Array(InternalRendererSchema),
  supported: Schema.Array(OutputModeSchema),
});

export type CommandMetadata = {
  readonly auth: { readonly required: boolean };
  readonly capabilities: {
    readonly dryRun: boolean;
    readonly fieldSelection: boolean;
    readonly rawJsonInput: boolean;
    readonly streaming: boolean;
  };
  readonly json?: JsonInputSpec;
  readonly kind: CommandKind;
};

const CommandMetadataKey = Context.Service<never, CommandMetadata>("@putdotio/cli/CommandMetadata");

const IntegerValuesKey = Context.Service<never, true>("@putdotio/cli/IntegerValues");

export const withCommandMetadata =
  (purpose: string, metadata: CommandMetadata) =>
  <const Name extends string, Input, ContextInput, E, R>(
    self: Command.Command<Name, Input, ContextInput, E, R>,
  ) =>
    Command.annotate(Command.withDescription(self, purpose), CommandMetadataKey, metadata);

export const withIntegerValues = Flag.annotate(IntegerValuesKey, true);

type CommandDescriptor = Schema.Schema.Type<typeof CommandDescriptorSchema>;

const decodeCommandDescriptor = Schema.decodeUnknownSync(CommandDescriptorSchema);

const leafPaths = (
  command: Command.Command.Any,
  path: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> => {
  const children = command.subcommands.flatMap((group) => group.commands);

  return children.length === 0
    ? [path]
    : children.flatMap((child) => leafPaths(child, [...path, child.name]));
};

const describeParamType = (command: string, param: CommandSpec.Argument) =>
  Match.value(param.type).pipe(
    Match.tag("Boolean", () => ({ type: "boolean" })),
    Match.tag("Int", () => ({ type: "integer" })),
    Match.tag("Choice", ({ values }) => ({ choices: values, type: "enum" })),
    Match.tag("String", () => ({
      type:
        Context.getOrUndefined(param.annotations, IntegerValuesKey) === true ? "integer" : "string",
    })),
    Match.orElse(({ _tag }) => {
      throw new Error(
        `Command \`${command}\` declares \`${param.name}\` with unsupported type ${_tag}.`,
      );
    }),
  );

const defaultValueOf = (fallbacks: ReadonlyArray<CommandSpec.Fallback>) => {
  const [first] = fallbacks;

  return first?._tag === "Default" ? first.value : undefined;
};

const describeLeaf = (root: Command.Command.Any, path: ReadonlyArray<string>) => {
  const command = path.slice(1).join(" ");
  const spec = Option.getOrThrow(CommandSpec.resolve(root, path, { builtIns: [] }));
  const metadata = Context.getOrUndefined(spec.annotations, CommandMetadataKey);

  if (metadata === undefined) {
    throw new Error(`Command \`${command}\` has no describe metadata.`);
  }

  const flags = spec.flags.map((flag) => ({
    ...describeParamType(command, flag),
    defaultValue: defaultValueOf(flag.fallbacks),
    description: flag.description,
    name: flag.name,
    repeated: flag.variadic !== undefined,
    required: flag.required,
  }));

  const args = spec.arguments.map((argument) => ({
    ...describeParamType(command, argument),
    description: argument.description,
    name: argument.name,
    required: argument.required,
  }));

  return decodeCommandDescriptor({
    auth: metadata.auth,
    capabilities: metadata.capabilities,
    command,
    input: {
      arguments: args.length > 0 ? args : undefined,
      flags,
      json: metadata.json,
    },
    kind: metadata.kind,
    purpose: spec.description,
  });
};

const hasFlag = (descriptor: CommandDescriptor, name: string) =>
  descriptor.input.flags.some((flag) => flag.name === name);

const validateCommandDescriptors = (descriptors: ReadonlyArray<CommandDescriptor>) => {
  const seenCommands = new Set<string>();

  for (const descriptor of descriptors) {
    if (seenCommands.has(descriptor.command)) {
      throw new Error(`Duplicate CLI command metadata entry: ${descriptor.command}`);
    }

    seenCommands.add(descriptor.command);

    if (descriptor.capabilities.dryRun && !hasFlag(descriptor, "dry-run")) {
      throw new Error(
        `Command metadata for \`${descriptor.command}\` advertises dry-run without a dry-run flag.`,
      );
    }

    if (descriptor.capabilities.rawJsonInput) {
      if (!hasFlag(descriptor, "json")) {
        throw new Error(
          `Command metadata for \`${descriptor.command}\` advertises raw JSON input without a json flag.`,
        );
      }

      if (descriptor.input.json === undefined) {
        throw new Error(
          `Command metadata for \`${descriptor.command}\` advertises raw JSON input without a JSON schema.`,
        );
      }
    }

    if (descriptor.capabilities.fieldSelection && !hasFlag(descriptor, "fields")) {
      throw new Error(
        `Command metadata for \`${descriptor.command}\` advertises field selection without a fields flag.`,
      );
    }

    if (hasFlag(descriptor, "page-all") && descriptor.kind !== "read") {
      throw new Error(
        `Command metadata for \`${descriptor.command}\` uses page-all outside a read command.`,
      );
    }
  }

  return descriptors;
};

export const describeCommandTree = (root: Command.Command.Any) =>
  validateCommandDescriptors(leafPaths(root, [root.name]).map((path) => describeLeaf(root, path)));

const stringSpec = (): JsonInputSpec => ({ kind: "string" });
const integerSpec = (): JsonInputSpec => ({ kind: "integer" });
const booleanSpec = (): JsonInputSpec => ({ kind: "boolean" });
const nullSpec = (): JsonInputSpec => ({ kind: "null" });

const enumSpec = (values: ReadonlyArray<string | number | boolean | null>): JsonInputSpec => ({
  kind: "enum",
  values: [...values],
});

const arraySpec = (items: JsonInputSpec): JsonInputSpec => ({ kind: "array", items });

const property = (name: string, schema: JsonInputSpec, required = true): JsonProperty => ({
  name,
  required,
  schema,
});

const objectSpec = (
  properties: ReadonlyArray<JsonProperty>,
  rules?: ReadonlyArray<string>,
): JsonInputSpec => ({
  kind: "object",
  properties,
  rules,
});

type SchemaAstNode = SchemaAST.AST | undefined;

const unwrapSchemaAst = (ast: SchemaAstNode): SchemaAstNode => {
  let current = ast;

  while (current && SchemaAST.isSuspend(current)) {
    current = current.thunk();
  }

  return current;
};

const schemaAstToJsonInputSpec = (ast: SchemaAstNode): JsonInputSpec => {
  const current = unwrapSchemaAst(ast);

  switch (current?._tag) {
    case "String":
      return stringSpec();
    case "Number":
      return integerSpec();
    case "Boolean":
      return booleanSpec();
    case "Undefined":
    case "Void":
    case "Null":
      return nullSpec();
    case "Literal": {
      const literal = current.literal ?? null;

      if (Predicate.isBigInt(literal)) {
        throw new Error("BigInt literals are not supported in CLI json metadata.");
      }

      return enumSpec([literal]);
    }

    case "Arrays": {
      const item = current.rest[0] ?? current.elements[0];

      if (!item) {
        throw new Error("Unable to derive an array item schema from an empty tuple AST.");
      }

      return arraySpec(schemaAstToJsonInputSpec(item));
    }

    case "Objects":
      return objectSpec(
        current.propertySignatures.map((propertySignature) =>
          property(
            String(propertySignature.name),
            schemaAstToJsonInputSpec(propertySignature.type),
            !SchemaAST.isOptional(propertySignature.type),
          ),
        ),
      );
    case "Union": {
      const definedTypes = current.types.filter(
        (type) => unwrapSchemaAst(type)?._tag !== "Undefined",
      );

      const enumValues = definedTypes.flatMap((type) => {
        const unwrapped = unwrapSchemaAst(type);

        if (unwrapped?._tag === "Literal") {
          const literal = unwrapped.literal ?? null;

          return Predicate.isBigInt(literal) ? [] : [literal];
        }

        if (unwrapped?._tag === "Null" || unwrapped?._tag === "Void") {
          return [null];
        }

        return [];
      });

      if (enumValues.length === definedTypes.length && enumValues.length > 0) {
        return enumSpec(enumValues);
      }

      if (definedTypes.length === 1) {
        return schemaAstToJsonInputSpec(definedTypes[0]);
      }

      throw new Error("Only optional unions are supported when deriving CLI json metadata.");
    }

    default:
      throw new Error(
        `Unsupported schema AST node for CLI json metadata: ${current?._tag ?? "unknown"}`,
      );
  }
};

export const jsonInputSpecFromSchema = <A>(
  schema: Schema.Codec<A>,
  rules?: ReadonlyArray<string>,
): JsonInputSpec => {
  const spec = schemaAstToJsonInputSpec(schema.ast);

  return rules && spec.kind === "object" ? { ...spec, rules } : spec;
};
