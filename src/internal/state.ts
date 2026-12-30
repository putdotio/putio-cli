import { DEFAULT_PUTIO_API_BASE_URL } from "@putdotio/sdk";
import {
  Clock,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Random,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";

import {
  AUTH_PROFILE_NAME_DESCRIPTION,
  invalidAuthProfileMessage,
  parseAuthProfileName,
} from "./auth-profile.js";
import type { AuthProfileName } from "./auth-profile.js";
import { CONFIG_FILE_MODE } from "./constants.js";
import { CliConfig, CliConfigError } from "./config.js";
import { CliRuntime } from "./runtime.js";

const AuthMethodSchema = Schema.Literals(["device", "token"] as const);

export type AuthMethod = Schema.Schema.Type<typeof AuthMethodSchema>;

export const PutioCliProfileConfigSchema = Schema.Struct({
  api_base_url: Schema.optional(Schema.NonEmptyString),
  auth_method: Schema.optional(AuthMethodSchema),
  auth_token: Schema.optional(Schema.NonEmptyString),
});

export type PutioCliProfileConfig = Schema.Schema.Type<typeof PutioCliProfileConfigSchema>;

export const PutioCliConfigSchema = Schema.Struct({
  api_base_url: Schema.NonEmptyString,
  auth_method: Schema.optional(AuthMethodSchema),
  auth_token: Schema.optional(Schema.NonEmptyString),
  default_profile: Schema.optional(Schema.NonEmptyString),
  profiles: Schema.optional(Schema.Record(Schema.String, PutioCliProfileConfigSchema)),
  telemetry_disabled: Schema.optional(Schema.Boolean),
});

export type PutioCliConfig = Schema.Schema.Type<typeof PutioCliConfigSchema>;

export const ResolvedAuthStateSchema = Schema.Struct({
  apiBaseUrl: Schema.NonEmptyString,
  configPath: Schema.NonEmptyString,
  profile: Schema.NullOr(Schema.NonEmptyString),
  source: Schema.Literals(["env", "config", "profile"] as const),
  token: Schema.Redacted(Schema.NonEmptyString),
});

export type ResolvedAuthState = Schema.Schema.Type<typeof ResolvedAuthStateSchema>;

export const AuthStatusSchema = Schema.Struct({
  apiBaseUrl: Schema.NonEmptyString,
  authMethod: Schema.NullOr(AuthMethodSchema),
  authenticated: Schema.Boolean,
  configPath: Schema.NonEmptyString,
  defaultProfile: Schema.NullOr(Schema.NonEmptyString),
  profile: Schema.NullOr(Schema.NonEmptyString),
  source: Schema.NullOr(Schema.Literals(["env", "config", "profile"] as const)),
});

export type AuthStatus = Schema.Schema.Type<typeof AuthStatusSchema>;

export const AuthProfileSummarySchema = Schema.Struct({
  apiBaseUrl: Schema.NonEmptyString,
  authMethod: Schema.NullOr(AuthMethodSchema),
  authenticated: Schema.Boolean,
  current: Schema.Boolean,
  name: Schema.NonEmptyString,
});

export type AuthProfileSummary = Schema.Schema.Type<typeof AuthProfileSummarySchema>;

export const AuthProfileListSchema = Schema.Struct({
  configPath: Schema.NonEmptyString,
  defaultProfile: Schema.NullOr(Schema.NonEmptyString),
  profiles: Schema.Array(AuthProfileSummarySchema),
});

export type AuthProfileList = Schema.Schema.Type<typeof AuthProfileListSchema>;

export class AuthStateError extends Data.TaggedError("AuthStateError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const CONFIG_LOCK_RETRY_INTERVAL = "25 millis";
const CONFIG_LOCK_MAX_RETRIES = 600;
const CONFIG_LOCK_STALE_AFTER_MS = 10_000;

type AuthProfileSelection = {
  readonly profile?: string;
};

type CliStateFailure = AuthStateError | CliConfigError;

type TelemetryStatus = { readonly configPath: string; readonly enabled: boolean };

type PersistedAuthInput = {
  readonly apiBaseUrl?: string;
  readonly authMethod: AuthMethod;
  readonly token: string;
};

export type CliStateService = {
  readonly getTelemetryStatus: Effect.Effect<TelemetryStatus, CliStateFailure>;
  readonly loadPersistedState: (
    configPath?: string,
  ) => Effect.Effect<PutioCliConfig | null, CliStateFailure>;
  readonly savePersistedState: (
    state: PersistedAuthInput,
    configPath?: string,
    selection?: AuthProfileSelection,
  ) => Effect.Effect<
    {
      readonly configPath: string;
      readonly profile: string | null;
      readonly state: PutioCliConfig;
    },
    CliStateFailure
  >;
  readonly setTelemetryEnabled: (
    enabled: boolean,
  ) => Effect.Effect<TelemetryStatus, CliStateFailure>;
  readonly clearPersistedState: (
    configPath?: string,
    selection?: AuthProfileSelection,
  ) => Effect.Effect<
    { readonly cleared: boolean; readonly configPath: string; readonly profile: string | null },
    CliStateFailure
  >;
  readonly listProfiles: Effect.Effect<AuthProfileList, CliStateFailure>;
  readonly getAuthStatus: (
    selection?: AuthProfileSelection,
  ) => Effect.Effect<AuthStatus, CliStateFailure>;
  readonly removeProfile: (
    profile: string,
  ) => Effect.Effect<
    { readonly configPath: string; readonly profile: string; readonly removed: boolean },
    CliStateFailure
  >;
  readonly resolveAuthState: (
    selection?: AuthProfileSelection,
  ) => Effect.Effect<ResolvedAuthState, CliStateFailure>;
  readonly useProfile: (
    profile: string,
  ) => Effect.Effect<{ readonly configPath: string; readonly profile: string }, CliStateFailure>;
};

export class CliState extends Context.Service<CliState, CliStateService>()(
  "@putdotio/cli/CliState",
) {}

const decodePersistedConfig = Schema.decodeUnknownResult(
  Schema.fromJsonString(PutioCliConfigSchema),
  { onExcessProperty: "error" },
);

const decodeJsonText = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

const toAuthStateError = (message: string) => (cause: unknown) =>
  new AuthStateError({ message, cause });

export const validateAuthProfileName = (
  profile: string,
): Effect.Effect<AuthProfileName, AuthStateError> =>
  Effect.fromOption(
    parseAuthProfileName(profile),
    () => new AuthStateError({ message: invalidAuthProfileMessage(profile) }),
  );

const validateOptionalProfileName = (profile: string | undefined) =>
  profile === undefined ? Effect.undefined : validateAuthProfileName(profile);

const isInvalidProfileName = (name: string) => Option.isNone(parseAuthProfileName(name));

const invalidProfileField = (state: PutioCliConfig) => {
  if (state.default_profile !== undefined && isInvalidProfileName(state.default_profile)) {
    return "default_profile";
  }

  return Object.keys(state.profiles ?? {}).some(isInvalidProfileName) ? "profiles" : undefined;
};

export const parsePersistedConfig = (raw: string): Result.Result<PutioCliConfig, AuthStateError> =>
  Result.flatMap(
    Result.mapError(
      decodePersistedConfig(raw),
      (cause) =>
        new AuthStateError({
          cause,
          message: Result.isSuccess(decodeJsonText(raw))
            ? "Stored CLI config does not match the expected schema."
            : "Stored CLI config is not valid JSON.",
        }),
    ),
    (state) => {
      const field = invalidProfileField(state);

      return field === undefined
        ? Result.succeed(state)
        : Result.fail(
            new AuthStateError({
              message: `Invalid profile name in \`${field}\`. ${AUTH_PROFILE_NAME_DESCRIPTION}`,
            }),
          );
    },
  );

const profileConfigApiBaseUrl = (state: PutioCliConfig, profile: PutioCliProfileConfig) =>
  profile.api_base_url ?? state.api_base_url;

const storedAuthMethod = (entry: {
  readonly auth_method?: AuthMethod;
  readonly auth_token?: string;
}): AuthMethod | null =>
  Predicate.isString(entry.auth_token) ? (entry.auth_method ?? "device") : null;

const selectProfileName = Effect.fnUntraced(function* (input: {
  readonly explicitProfile?: string;
  readonly runtimeProfile?: string;
  readonly state: PutioCliConfig | null;
}) {
  const explicitProfile = yield* validateOptionalProfileName(input.explicitProfile);

  if (explicitProfile !== undefined) {
    return explicitProfile;
  }

  const runtimeProfile = yield* validateOptionalProfileName(input.runtimeProfile);

  if (runtimeProfile !== undefined) {
    return runtimeProfile;
  }

  return yield* validateOptionalProfileName(input.state?.default_profile);
});

const shouldRemoveConfigFile = (state: PutioCliConfig) =>
  state.api_base_url === DEFAULT_PUTIO_API_BASE_URL &&
  state.auth_token === undefined &&
  state.default_profile === undefined &&
  state.telemetry_disabled !== true &&
  Object.keys(state.profiles ?? {}).length === 0;

const makeUniqueToken = Effect.map(Random.nextIntBetween(0, Number.MAX_SAFE_INTEGER), (value) =>
  value.toString(36),
);

class ConfigLockBusy extends Data.TaggedError("ConfigLockBusy")<{
  readonly lockPath: string;
}> {}

const makeEmptyState = (apiBaseUrl = DEFAULT_PUTIO_API_BASE_URL): PutioCliConfig => ({
  api_base_url: apiBaseUrl,
});

const noTokenForProfile = (profile: string) =>
  new AuthStateError({
    message: `No put.io token is configured for profile \`${profile}\`. Set PUTIO_CLI_TOKEN or run \`putio auth login --profile ${profile}\`.`,
  });

export const CliStateLive = Layer.effect(
  CliState,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* CliRuntime;
    const config = yield* CliConfig;

    const persistConfig = Effect.fnUntraced(function* (
      effectiveConfigPath: string,
      state: PutioCliConfig,
      message: string,
    ) {
      if (shouldRemoveConfigFile(state)) {
        return yield* fs
          .remove(effectiveConfigPath, { force: true })
          .pipe(Effect.mapError(toAuthStateError(message)));
      }

      const targetPath = yield* fs.realPath(effectiveConfigPath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(effectiveConfigPath)),
        Effect.mapError(toAuthStateError(message)),
      );

      yield* fs
        .makeDirectory(runtime.dirname(targetPath), { recursive: true })
        .pipe(Effect.mapError(toAuthStateError(message)));

      const tempPath = `${targetPath}.${yield* makeUniqueToken}.tmp`;

      yield* fs
        .writeFileString(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
          flag: "wx",
          mode: CONFIG_FILE_MODE,
        })
        .pipe(
          Effect.andThen(fs.chmod(tempPath, CONFIG_FILE_MODE)),
          Effect.andThen(fs.rename(tempPath, targetPath)),
          Effect.onError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
          Effect.mapError(toAuthStateError(message)),
        );
    });

    const isStaleLockFile = Effect.fnUntraced(function* (path: string) {
      const info = yield* fs
        .stat(path)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));

      if (info === null || Option.isNone(info.mtime)) {
        return false;
      }

      const now = yield* Clock.currentTimeMillis;

      return now - info.mtime.value.getTime() > CONFIG_LOCK_STALE_AFTER_MS;
    });

    const removeIfStale = Effect.fnUntraced(function* (path: string) {
      if (yield* isStaleLockFile(path)) {
        yield* fs.remove(path, { force: true });
      }
    });

    const breakStaleConfigLock = Effect.fnUntraced(function* (lockPath: string) {
      const breakerPath = `${lockPath}.break`;

      if (!(yield* isStaleLockFile(lockPath))) {
        return;
      }

      yield* fs.writeFileString(breakerPath, "", { flag: "wx", mode: CONFIG_FILE_MODE }).pipe(
        Effect.andThen(
          removeIfStale(lockPath).pipe(
            Effect.ensuring(fs.remove(breakerPath, { force: true }).pipe(Effect.ignore)),
          ),
        ),
        Effect.catchReason("PlatformError", "AlreadyExists", () => removeIfStale(breakerPath)),
      );
    });

    const acquireConfigLock = (lockPath: string, token: string) =>
      fs.writeFileString(lockPath, token, { flag: "wx", mode: CONFIG_FILE_MODE }).pipe(
        Effect.catchReason("PlatformError", "AlreadyExists", () =>
          breakStaleConfigLock(lockPath).pipe(
            Effect.andThen(Effect.fail(new ConfigLockBusy({ lockPath }))),
          ),
        ),
        Effect.retry({
          schedule: Schedule.spaced(CONFIG_LOCK_RETRY_INTERVAL),
          times: CONFIG_LOCK_MAX_RETRIES,
          while: (error) => Predicate.isTagged(error, "ConfigLockBusy"),
        }),
      );

    const releaseConfigLock = (lockPath: string, token: string) =>
      fs.readFileString(lockPath, "utf8").pipe(
        Effect.flatMap((owner) =>
          owner === token ? fs.remove(lockPath, { force: true }) : Effect.void,
        ),
        Effect.ignore,
      );

    const withConfigLock = <A, E>(
      effectiveConfigPath: string,
      message: string,
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<A, E | AuthStateError> =>
      Effect.gen(function* () {
        const lockPath = `${effectiveConfigPath}.lock`;
        const token = yield* makeUniqueToken;

        return yield* Effect.acquireUseRelease(
          fs.makeDirectory(runtime.dirname(effectiveConfigPath), { recursive: true }).pipe(
            Effect.andThen(acquireConfigLock(lockPath, token)),
            Effect.mapError(
              (cause) =>
                new AuthStateError({
                  message: Predicate.isTagged(cause, "ConfigLockBusy")
                    ? `${message} Another putio process is updating the config; if none is running, remove ${lockPath}.`
                    : message,
                  cause,
                }),
            ),
          ),
          () => effect,
          () => releaseConfigLock(lockPath, token),
        );
      });

    const loadPersistedState = Effect.fn("CliState.loadPersistedState")(function* (
      configPath?: string,
    ): Effect.fn.Return<PutioCliConfig | null, CliStateFailure> {
      const effectiveConfigPath = configPath ?? (yield* config.runtimeConfig).configPath;

      const rawConfig = yield* fs.readFileString(effectiveConfigPath, "utf8").pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
        Effect.mapError(
          (cause) =>
            new CliConfigError({
              cause,
              configPath: effectiveConfigPath,
              unreadable: true,
              message: `Unable to read CLI config at ${effectiveConfigPath}.`,
            }),
        ),
      );

      if (rawConfig === null) {
        return null;
      }

      return yield* Effect.fromResult(parsePersistedConfig(rawConfig)).pipe(
        Effect.mapError(
          (cause) =>
            new CliConfigError({
              cause,
              configPath: effectiveConfigPath,
              message: `${effectiveConfigPath}: ${cause.message}`,
            }),
        ),
      );
    });

    const getTelemetryStatus = Effect.gen(function* () {
      const configPath = yield* config.configPath;
      const state = yield* loadPersistedState(configPath);

      return { configPath, enabled: state?.telemetry_disabled !== true };
    }).pipe(Effect.withSpan("CliState.getTelemetryStatus"));

    const setTelemetryEnabled = Effect.fn("CliState.setTelemetryEnabled")(function* (
      enabled: boolean,
    ) {
      const configPath = yield* config.configPath;
      const message = `Unable to update telemetry preference at ${configPath}.`;

      yield* withConfigLock(
        configPath,
        message,
        Effect.gen(function* () {
          const state = (yield* loadPersistedState(configPath)) ?? makeEmptyState();

          yield* persistConfig(
            configPath,
            { ...state, telemetry_disabled: enabled ? undefined : true },
            message,
          );
        }),
      );

      return { configPath, enabled };
    });

    const savePersistedState = Effect.fn("CliState.savePersistedState")(function* (
      state: PersistedAuthInput,
      configPath?: string,
      selection: AuthProfileSelection = {},
    ) {
      const runtimeConfig = yield* config.runtimeConfig;
      const effectiveConfigPath = configPath ?? runtimeConfig.configPath;
      const message = `Unable to write CLI config to ${effectiveConfigPath}.`;

      return yield* withConfigLock(
        effectiveConfigPath,
        message,
        Effect.gen(function* () {
          const existingConfig = yield* loadPersistedState(effectiveConfigPath);

          const selectedProfile = yield* selectProfileName({
            explicitProfile: selection.profile,
            runtimeProfile: runtimeConfig.profile,
            state: existingConfig,
          });

          const persistedState = existingConfig ?? makeEmptyState(state.apiBaseUrl);

          if (selectedProfile) {
            const existingProfiles = persistedState.profiles ?? {};
            const existingProfile = existingProfiles[selectedProfile];

            const nextState: PutioCliConfig = {
              ...persistedState,
              profiles: {
                ...existingProfiles,
                [selectedProfile]: {
                  api_base_url:
                    state.apiBaseUrl ??
                    existingProfile?.api_base_url ??
                    persistedState.api_base_url,
                  auth_method: state.authMethod,
                  auth_token: state.token,
                },
              },
            };

            yield* persistConfig(effectiveConfigPath, nextState, message);

            return { configPath: effectiveConfigPath, profile: selectedProfile, state: nextState };
          }

          const nextState: PutioCliConfig = {
            ...persistedState,
            api_base_url: state.apiBaseUrl ?? persistedState.api_base_url,
            auth_method: state.authMethod,
            auth_token: state.token,
          };

          yield* persistConfig(effectiveConfigPath, nextState, message);

          return { configPath: effectiveConfigPath, profile: null, state: nextState };
        }),
      );
    });

    const clearPersistedState = Effect.fn("CliState.clearPersistedState")(function* (
      configPath?: string,
      selection: AuthProfileSelection = {},
    ) {
      const runtimeConfig = yield* config.runtimeConfig;
      const effectiveConfigPath = configPath ?? runtimeConfig.configPath;
      const message = `Unable to clear CLI auth state at ${effectiveConfigPath}.`;

      return yield* withConfigLock(
        effectiveConfigPath,
        message,
        Effect.gen(function* () {
          const existingConfig = yield* loadPersistedState(effectiveConfigPath);

          const selectedProfile = yield* selectProfileName({
            explicitProfile: selection.profile,
            runtimeProfile: runtimeConfig.profile,
            state: existingConfig,
          });

          if (existingConfig === null) {
            return {
              cleared: false,
              configPath: effectiveConfigPath,
              profile: selectedProfile ?? null,
            };
          }

          if (selectedProfile) {
            const existingProfiles = existingConfig.profiles ?? {};
            const existingProfile = existingProfiles[selectedProfile];

            if (existingProfile === undefined) {
              return { cleared: false, configPath: effectiveConfigPath, profile: selectedProfile };
            }

            yield* persistConfig(
              effectiveConfigPath,
              {
                ...existingConfig,
                profiles: {
                  ...existingProfiles,
                  [selectedProfile]: {
                    api_base_url: existingProfile.api_base_url ?? existingConfig.api_base_url,
                  },
                },
              },
              message,
            );

            return {
              cleared: Predicate.isString(existingProfile.auth_token),
              configPath: effectiveConfigPath,
              profile: selectedProfile,
            };
          }

          yield* persistConfig(
            effectiveConfigPath,
            { ...existingConfig, auth_method: undefined, auth_token: undefined },
            message,
          );

          return {
            cleared: Predicate.isString(existingConfig.auth_token),
            configPath: effectiveConfigPath,
            profile: null,
          };
        }),
      );
    });

    const listProfiles = Effect.gen(function* () {
      const runtimeConfig = yield* config.runtimeConfig;
      const state = yield* loadPersistedState(runtimeConfig.configPath);

      const currentProfile = yield* selectProfileName({
        runtimeProfile: runtimeConfig.profile,
        state,
      });

      const profiles = Object.entries(state?.profiles ?? {})
        .map(([name, profile]) => ({
          apiBaseUrl: profileConfigApiBaseUrl(state ?? makeEmptyState(), profile),
          authMethod: storedAuthMethod(profile),
          authenticated: Predicate.isString(profile.auth_token),
          current: currentProfile === name,
          name,
        }))
        .sort((left, right) => left.name.localeCompare(right.name));

      return {
        configPath: runtimeConfig.configPath,
        defaultProfile: state?.default_profile ?? null,
        profiles,
      };
    }).pipe(Effect.withSpan("CliState.listProfiles"));

    const getAuthStatus = Effect.fn("CliState.getAuthStatus")(function* (
      selection: AuthProfileSelection = {},
    ): Effect.fn.Return<AuthStatus, CliStateFailure> {
      const runtimeConfig = yield* config.runtimeConfig;

      const unauthenticated = (input: {
        readonly defaultProfile: string | null;
        readonly profile: string | null;
      }): AuthStatus => ({
        authMethod: null,
        authenticated: false,
        source: null,
        apiBaseUrl: runtimeConfig.apiBaseUrl,
        configPath: runtimeConfig.configPath,
        ...input,
      });

      if (runtimeConfig.token) {
        return {
          authMethod: null,
          authenticated: true,
          source: "env",
          apiBaseUrl: runtimeConfig.apiBaseUrl,
          configPath: runtimeConfig.configPath,
          defaultProfile: null,
          profile:
            (yield* validateOptionalProfileName(selection.profile)) ??
            (yield* validateOptionalProfileName(runtimeConfig.profile)) ??
            null,
        };
      }

      const state = yield* loadPersistedState(runtimeConfig.configPath);

      const selectedProfile = yield* selectProfileName({
        explicitProfile: selection.profile,
        runtimeProfile: runtimeConfig.profile,
        state,
      });

      if (selectedProfile) {
        if (state === null) {
          return unauthenticated({ defaultProfile: null, profile: selectedProfile });
        }

        const profile = state.profiles?.[selectedProfile];

        return profile === undefined || !Predicate.isString(profile.auth_token)
          ? unauthenticated({
              defaultProfile: state.default_profile ?? null,
              profile: selectedProfile,
            })
          : {
              authMethod: storedAuthMethod(profile),
              authenticated: true,
              source: "profile",
              apiBaseUrl: profileConfigApiBaseUrl(state, profile),
              configPath: runtimeConfig.configPath,
              defaultProfile: state.default_profile ?? null,
              profile: selectedProfile,
            };
      }

      return state === null
        ? unauthenticated({ defaultProfile: null, profile: null })
        : {
            authMethod: storedAuthMethod(state),
            authenticated: Predicate.isString(state.auth_token),
            source: Predicate.isString(state.auth_token) ? "config" : null,
            apiBaseUrl: state.api_base_url,
            configPath: runtimeConfig.configPath,
            defaultProfile: state.default_profile ?? null,
            profile: null,
          };
    });

    const removeProfile = Effect.fn("CliState.removeProfile")(function* (profile: string) {
      const profileName = yield* validateAuthProfileName(profile);
      const { configPath } = yield* config.runtimeConfig;
      const message = `Unable to remove auth profile \`${profileName}\` at ${configPath}.`;

      return yield* withConfigLock(
        configPath,
        message,
        Effect.gen(function* () {
          const state = yield* loadPersistedState(configPath);

          if (state === null || state.profiles?.[profileName] === undefined) {
            return { configPath, profile: profileName, removed: false };
          }

          const { [profileName]: _removed, ...remainingProfiles } = state.profiles;

          yield* persistConfig(
            configPath,
            {
              ...state,
              default_profile:
                state.default_profile === profileName ? undefined : state.default_profile,
              profiles: Object.keys(remainingProfiles).length > 0 ? remainingProfiles : undefined,
            },
            message,
          );

          return { configPath, profile: profileName, removed: true };
        }),
      );
    });

    const resolveAuthState = Effect.fn("CliState.resolveAuthState")(function* (
      selection: AuthProfileSelection = {},
    ): Effect.fn.Return<ResolvedAuthState, CliStateFailure> {
      const runtimeConfig = yield* config.runtimeConfig;

      const explicitOrEnvProfile =
        (yield* validateOptionalProfileName(selection.profile)) ??
        (yield* validateOptionalProfileName(runtimeConfig.profile)) ??
        null;

      if (runtimeConfig.token) {
        return {
          token: runtimeConfig.token,
          apiBaseUrl: runtimeConfig.apiBaseUrl,
          source: "env",
          configPath: runtimeConfig.configPath,
          profile: explicitOrEnvProfile,
        };
      }

      const state = yield* loadPersistedState(runtimeConfig.configPath);

      const selectedProfile = yield* selectProfileName({
        explicitProfile: selection.profile,
        runtimeProfile: runtimeConfig.profile,
        state,
      });

      if (selectedProfile) {
        const profile = state?.profiles?.[selectedProfile];

        if (state === null || profile === undefined || !Predicate.isString(profile.auth_token)) {
          return yield* noTokenForProfile(selectedProfile);
        }

        return {
          token: Redacted.make(profile.auth_token),
          apiBaseUrl: profileConfigApiBaseUrl(state, profile),
          source: "profile",
          configPath: runtimeConfig.configPath,
          profile: selectedProfile,
        };
      }

      if (state === null || !Predicate.isString(state.auth_token)) {
        return yield* new AuthStateError({
          message: "No put.io token is configured. Set PUTIO_CLI_TOKEN or run `putio auth login`.",
        });
      }

      return {
        token: Redacted.make(state.auth_token),
        apiBaseUrl: state.api_base_url,
        source: "config",
        configPath: runtimeConfig.configPath,
        profile: null,
      };
    });

    const useProfile = Effect.fn("CliState.useProfile")(function* (profile: string) {
      const profileName = yield* validateAuthProfileName(profile);
      const { configPath } = yield* config.runtimeConfig;
      const message = `Unable to set the default auth profile at ${configPath}.`;

      return yield* withConfigLock(
        configPath,
        message,
        Effect.gen(function* () {
          const state = yield* loadPersistedState(configPath);

          if (state?.profiles?.[profileName] === undefined) {
            return yield* new AuthStateError({
              message: `Auth profile \`${profileName}\` does not exist. Run \`putio auth login --profile ${profileName}\` first.`,
            });
          }

          yield* persistConfig(configPath, { ...state, default_profile: profileName }, message);

          return { configPath, profile: profileName };
        }),
      );
    });

    return CliState.of({
      clearPersistedState,
      getAuthStatus,
      getTelemetryStatus,
      listProfiles,
      loadPersistedState,
      removeProfile,
      resolveAuthState,
      savePersistedState,
      setTelemetryEnabled,
      useProfile,
    });
  }),
);

export const loadPersistedState = (configPath?: string) =>
  CliState.use((state) => state.loadPersistedState(configPath));

export const savePersistedState = (
  state: PersistedAuthInput,
  configPath?: string,
  selection?: AuthProfileSelection,
) => CliState.use((cliState) => cliState.savePersistedState(state, configPath, selection));

export const clearPersistedState = (configPath?: string, selection?: AuthProfileSelection) =>
  CliState.use((state) => state.clearPersistedState(configPath, selection));

export const getAuthStatus = (selection?: AuthProfileSelection) =>
  CliState.use((state) => state.getAuthStatus(selection));

// oxlint-disable-next-line effecttsgo/lazy-effect -- package root export keeps its call shape until the next major
export const getTelemetryStatus = () => CliState.use((state) => state.getTelemetryStatus);

// oxlint-disable-next-line effecttsgo/lazy-effect -- package root export keeps its call shape until the next major
export const listProfiles = () => CliState.use((state) => state.listProfiles);

export const removeProfile = (profile: string) =>
  CliState.use((state) => state.removeProfile(profile));

export const resolveAuthState = (selection?: AuthProfileSelection) =>
  CliState.use((state) => state.resolveAuthState(selection));

export const setTelemetryEnabled = (enabled: boolean) =>
  CliState.use((state) => state.setTelemetryEnabled(enabled));

export const useProfile = (profile: string) => CliState.use((state) => state.useProfile(profile));
