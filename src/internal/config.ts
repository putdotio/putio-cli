import { DEFAULT_PUTIO_API_BASE_URL, DEFAULT_PUTIO_WEB_APP_URL } from "@putdotio/sdk";
import { Config, Context, Data, Effect, Layer, Option, Redacted, Schema } from "effect";

import { PUTIO_CLI_APP_ID } from "./constants.js";
import {
  ENV_API_BASE_URL,
  ENV_CLI_CLIENT_NAME,
  ENV_CLI_CONFIG_PATH,
  ENV_CLI_PROFILE,
  ENV_CLI_TOKEN,
  ENV_CLI_WEB_APP_URL,
  ENV_UPLOAD_BASE_URL,
  ENV_XDG_CONFIG_HOME,
} from "./env.js";
import { CliRuntime } from "./runtime.js";

const UrlStringSchema = Schema.NonEmptyString.pipe(
  Schema.check(
    Schema.makeFilter((value) =>
      URL.canParse(value) ? undefined : "Expected a valid absolute URL",
    ),
  ),
);

const PutioCliAuthFlowConfigSchema = Schema.Struct({
  appId: Schema.NonEmptyString,
  clientName: Schema.NonEmptyString,
  webAppUrl: UrlStringSchema,
});

type PutioCliAuthFlowConfig = Schema.Schema.Type<typeof PutioCliAuthFlowConfigSchema>;

const CliRuntimeConfigSchema = Schema.Struct({
  apiBaseUrl: UrlStringSchema,
  configPath: Schema.NonEmptyString,
  profile: Schema.optional(Schema.NonEmptyString),
  token: Schema.optional(Schema.Redacted(Schema.NonEmptyString)),
  uploadBaseUrl: Schema.optional(UrlStringSchema),
});

type CliRuntimeConfig = Schema.Schema.Type<typeof CliRuntimeConfigSchema>;

export class CliConfigError extends Data.TaggedError("CliConfigError")<{
  readonly message: string;
  readonly configPath?: string;
  readonly unreadable?: boolean;
  readonly cause?: unknown;
}> {}

export type CliConfigService = {
  readonly authFlowConfig: Effect.Effect<PutioCliAuthFlowConfig, CliConfigError>;
  readonly configPath: Effect.Effect<string, CliConfigError>;
  readonly runtimeConfig: Effect.Effect<CliRuntimeConfig, CliConfigError>;
};

export class CliConfig extends Context.Service<CliConfig, CliConfigService>()(
  "@putdotio/cli/CliConfig",
) {}

const trimToOption = (raw: string) => {
  const trimmed = raw.trim();

  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

const optionalTrimmedString = (name: string) =>
  Config.option(Config.String(name)).pipe(Config.map(Option.flatMap(trimToOption)));

const optionalTrimmedRedacted = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.map((value) =>
      Option.flatMap(value, (secret) =>
        Option.map(trimToOption(Redacted.value(secret)), (trimmed) => Redacted.make(trimmed)),
      ),
    ),
  );

export const buildConfigPath = (input: {
  readonly explicitConfigPath?: string;
  readonly xdgConfigHome?: string;
  readonly homePath: string;
  readonly joinPath: (...segments: ReadonlyArray<string>) => string;
}) =>
  input.explicitConfigPath
    ? input.explicitConfigPath
    : input.xdgConfigHome
      ? input.joinPath(input.xdgConfigHome, "putio", "config.json")
      : input.joinPath(input.homePath, ".config", "putio", "config.json");

const decodeAuthFlowConfig = Schema.decodeUnknownEffect(PutioCliAuthFlowConfigSchema);
const decodeRuntimeConfig = Schema.decodeUnknownEffect(CliRuntimeConfigSchema);

const toCliConfigError =
  (message: string) =>
  (cause: Config.ConfigError | Schema.SchemaError): CliConfigError => {
    const detail = cause.message.trim();

    return new CliConfigError({
      cause,
      message: detail.length > 0 ? `${message} ${detail}` : message,
    });
  };

export const CliConfigLive = Layer.effect(
  CliConfig,
  Effect.gen(function* () {
    const runtime = yield* CliRuntime;

    const configPath = yield* Effect.cached(
      Effect.gen(function* () {
        const homePath = yield* runtime.getHomeDirectory;
        const explicitConfigPath = yield* optionalTrimmedString(ENV_CLI_CONFIG_PATH);
        const xdgConfigHome = yield* optionalTrimmedString(ENV_XDG_CONFIG_HOME);

        return buildConfigPath({
          explicitConfigPath: Option.getOrUndefined(explicitConfigPath),
          homePath,
          joinPath: runtime.joinPath,
          xdgConfigHome: Option.getOrUndefined(xdgConfigHome),
        });
      }).pipe(Effect.mapError(toCliConfigError("Unable to resolve the CLI config path."))),
    );

    const authFlowConfig = yield* Effect.cached(
      Effect.gen(function* () {
        const hostName = yield* runtime.getHostname;

        const value = yield* Config.all({
          appId: Config.succeed(PUTIO_CLI_APP_ID),
          clientName: optionalTrimmedString(ENV_CLI_CLIENT_NAME).pipe(
            Config.map((option) => Option.getOrElse(option, () => `putio-cli@${hostName}`)),
          ),
          webAppUrl: optionalTrimmedString(ENV_CLI_WEB_APP_URL).pipe(
            Config.map((option) => Option.getOrElse(option, () => DEFAULT_PUTIO_WEB_APP_URL)),
          ),
        });

        return yield* decodeAuthFlowConfig(value);
      }).pipe(
        Effect.mapError(toCliConfigError("Unable to resolve the CLI auth flow configuration.")),
      ),
    );

    const runtimeConfig = yield* Effect.cached(
      Effect.gen(function* () {
        const resolvedConfigPath = yield* configPath;

        return yield* Effect.gen(function* () {
          const apiBaseUrl = yield* optionalTrimmedString(ENV_API_BASE_URL).pipe(
            Config.map((value) => Option.getOrElse(value, () => DEFAULT_PUTIO_API_BASE_URL)),
          );

          const token = yield* optionalTrimmedRedacted(ENV_CLI_TOKEN);
          const uploadBaseUrl = yield* optionalTrimmedString(ENV_UPLOAD_BASE_URL);
          const profile = yield* optionalTrimmedString(ENV_CLI_PROFILE);

          return yield* decodeRuntimeConfig({
            apiBaseUrl,
            configPath: resolvedConfigPath,
            profile: Option.getOrUndefined(profile),
            token: Option.getOrUndefined(token),
            uploadBaseUrl: Option.getOrUndefined(uploadBaseUrl),
          });
        }).pipe(
          Effect.mapError(toCliConfigError("Unable to resolve the CLI runtime configuration.")),
        );
      }),
    );

    return CliConfig.of({ authFlowConfig, configPath, runtimeConfig });
  }),
);

export const resolveCliRuntimeConfig = CliConfig.use((config) => config.runtimeConfig);

export const resolveCliAuthFlowConfig = CliConfig.use((config) => config.authFlowConfig);
