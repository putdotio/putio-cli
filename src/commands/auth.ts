import { Argument, Command, Flag, Prompt } from "effect/cli";
import { isPutioRateLimitError } from "@putdotio/sdk";
import {
  Cause,
  Console,
  Effect,
  Option,
  Queue,
  Redacted,
  Schema,
  Stdio,
  Stream,
  Terminal,
} from "effect";

import { translate } from "../i18n/index.js";
import {
  buildDeviceLinkUrl,
  openBrowser,
  resolveAuthFlowConfig,
  waitForDeviceToken,
} from "../internal/auth-flow.js";
import { AUTH_PROFILE_NAME_DESCRIPTION } from "../internal/auth-profile.js";
import {
  dryRunOption,
  getOption,
  jsonOption,
  outputOption,
  requireFlag,
  resolveMutationInput,
  validateResourceIdentifier,
  withAuthedSdk,
  writeDryRunPlan,
  CliCommandInputError,
  NonBlankStringSchema,
} from "../internal/command.js";
import { jsonInputSpecFromSchema, withCommandMetadata } from "../internal/command-specs.js";
import { resolveCliRuntimeConfig } from "../internal/config.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import { normalizeOutputMode, writeOutput } from "../internal/output-service.js";
import { CliRuntime } from "../internal/runtime.js";
import { provideSdk, sdk } from "../internal/sdk.js";
import {
  AuthStateError,
  clearPersistedState,
  getAuthStatus,
  listProfiles,
  removeProfile,
  savePersistedState,
  useProfile,
  validateAuthProfileName,
} from "../internal/state.js";
import type { AuthStatus } from "../internal/state.js";
import {
  renderAuthLoginSuccessTerminal,
  renderAuthLoginTerminal,
} from "../internal/terminal/auth-terminal.js";

const openOption = Flag.Boolean("open").pipe(Flag.withDefault(false));
const timeoutSecondsOption = Flag.Int("timeout-seconds").pipe(Flag.optional);
const previewCodeOption = Flag.String("code").pipe(Flag.withDefault("PUTIO1"));

const tokenOption = Flag.Boolean("token").pipe(
  Flag.withDescription("Prompt for an existing put.io token without echoing it, then save it."),
  Flag.withDefault(false),
);

const tokenStdinOption = Flag.Boolean("token-stdin").pipe(
  Flag.withDescription("Read an existing put.io token from standard input, then save it."),
  Flag.withDefault(false),
);

const profileOption = Flag.String("profile").pipe(
  Flag.withDescription(AUTH_PROFILE_NAME_DESCRIPTION),
  Flag.optional,
);

const profileArgument = Argument.String("profile").pipe(
  Argument.withDescription(AUTH_PROFILE_NAME_DESCRIPTION),
);

const approveCodeArgument = Argument.String("code").pipe(
  Argument.withDescription("Short code displayed by the device requesting authorization."),
  Argument.optional,
);

const AuthApproveInputSchema = Schema.Struct({
  code: NonBlankStringSchema,
});

const readLoginKey = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal;
  const input = yield* terminal.readInput;

  while (true) {
    const event = yield* Queue.take(input);
    const keyInput = Option.getOrElse(event.input, () => "").toLowerCase();

    if (event.key.ctrl && event.key.name === "c") {
      return "interrupt" as const;
    }

    if (event.key.name === "o" || keyInput === "o") {
      return "open" as const;
    }
  }
}).pipe(
  Effect.scoped,
  Effect.catchIf(Cause.isDone, () => Effect.succeed("closed" as const)),
);

const handleLoginKeys = (url: string) =>
  Effect.gen(function* () {
    const runtimeService = yield* CliRuntime;

    if (!runtimeService.isInteractiveTerminal) {
      return yield* Effect.never;
    }

    const key = yield* readLoginKey;

    if (key === "interrupt") {
      return yield* Effect.interrupt;
    }

    if (key === "open") {
      yield* runtimeService.openExternal(url);
    }

    return yield* Effect.never;
  });

const resolveProfileArgument = (profile: string) =>
  validateAuthProfileName(profile).pipe(
    Effect.mapError((error) => new CliCommandInputError({ message: error.message })),
  );

const resolveProfileOption = (profile: Option.Option<string>) =>
  Option.match(profile, {
    onNone: () => Effect.undefined,
    onSome: resolveProfileArgument,
  });

const TOKEN_FLAGS = ["--token", "--token-stdin"] as const;

const isTokenFlag = (arg: string | undefined) => TOKEN_FLAGS.some((flag) => arg === flag);

const hasInlineTokenValue = (args: ReadonlyArray<string>) =>
  args.some(
    (arg, index) =>
      TOKEN_FLAGS.some((flag) => arg.startsWith(`${flag}=`)) ||
      (isTokenFlag(args[index - 1]) && !arg.startsWith("-")),
  );

export const rejectInlineAuthToken = (commandArgs: ReadonlyArray<string>) =>
  commandArgs[0] === "auth" && commandArgs[1] === "login" && hasInlineTokenValue(commandArgs)
    ? Effect.fail(
        new CliCommandInputError({
          message:
            "`--token` and `--token-stdin` take no value. Run `putio auth login --token` to be prompted, or pipe the token into `putio auth login --token-stdin`.",
        }),
      )
    : Effect.void;

const readTokenFromStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;

  return yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.mapError(
      () => new CliCommandInputError({ message: "Unable to read the token from standard input." }),
    ),
  );
});

const promptForToken = Effect.gen(function* () {
  const runtimeService = yield* CliRuntime;

  if (!runtimeService.isInteractiveTerminal) {
    return yield* new CliCommandInputError({
      message:
        "`auth login --token` needs an interactive terminal. Pipe the token into `auth login --token-stdin` instead.",
    });
  }

  const token = yield* Prompt.run(
    Prompt.Hidden({ message: translate("cli.auth.login.tokenPrompt") }),
  );

  return Redacted.value(token);
});

const validateExistingToken = (apiBaseUrl: string, token: string) =>
  provideSdk({ apiBaseUrl }, sdk.auth.validateToken(token)).pipe(
    Effect.mapError((error) =>
      isPutioRateLimitError(error)
        ? error
        : new AuthStateError({
            message: "Unable to validate the token with put.io. Check your connection and retry.",
          }),
    ),
    Effect.flatMap((result) =>
      result.result
        ? Effect.void
        : Effect.fail(
            new AuthStateError({
              message: "put.io rejected the token. Check that it is current and complete.",
            }),
          ),
    ),
  );

const loginWithExistingToken = (options: {
  readonly output: Option.Option<"json" | "text" | "ndjson">;
  readonly profile: Option.Option<string>;
  readonly source: "prompt" | "stdin";
}) =>
  Effect.gen(function* () {
    const runtime = yield* resolveCliRuntimeConfig;
    const apiBaseUrl = runtime.apiBaseUrl;

    const selectedProfile = yield* resolveProfileOption(options.profile);

    const rawToken = yield* options.source === "stdin" ? readTokenFromStdin : promptForToken;
    const token = rawToken.trim();

    if (token.length === 0) {
      return yield* new CliCommandInputError({ message: "No token was provided to `auth login`." });
    }

    yield* validateExistingToken(apiBaseUrl, token);

    const {
      configPath,
      profile: savedProfile,
      state,
    } = yield* savePersistedState({ apiBaseUrl, authMethod: "token", token }, undefined, {
      profile: selectedProfile,
    });

    yield* writeOutput(
      {
        apiBaseUrl: savedProfile
          ? (state.profiles?.[savedProfile]?.api_base_url ?? state.api_base_url)
          : state.api_base_url,
        authMethod: "token" as const,
        authenticated: true,
        configPath,
        profile: savedProfile,
      },
      getOption(options.output),
      renderAuthLoginSuccessTerminal,
    );
  });

const renderAuthStatus = (status: AuthStatus) =>
  status.authenticated
    ? [
        translate("cli.auth.status.authenticatedYes"),
        translate("cli.auth.status.source", {
          value: status.source ?? translate("cli.auth.status.unknown"),
        }),
        ...(status.authMethod === null
          ? []
          : [translate("cli.auth.status.authMethod", { value: status.authMethod })]),
        translate("cli.auth.status.profile", {
          value: status.profile ?? translate("cli.common.none"),
        }),
        translate("cli.auth.status.defaultProfile", {
          value: status.defaultProfile ?? translate("cli.common.none"),
        }),
        translate("cli.auth.status.apiBaseUrl", { value: status.apiBaseUrl }),
        translate("cli.auth.status.configPath", { value: status.configPath }),
      ].join("\n")
    : [
        translate("cli.auth.status.authenticatedNo"),
        translate("cli.auth.status.profile", {
          value: status.profile ?? translate("cli.common.none"),
        }),
        translate("cli.auth.status.defaultProfile", {
          value: status.defaultProfile ?? translate("cli.common.none"),
        }),
        translate("cli.auth.status.apiBaseUrl", { value: status.apiBaseUrl }),
        translate("cli.auth.status.configPath", { value: status.configPath }),
      ].join("\n");

const authStatus = Command.make(
  "status",
  { output: outputOption, profile: profileOption },
  ({ output, profile }) =>
    Effect.gen(function* () {
      const selectedProfile = yield* resolveProfileOption(profile);

      const status = yield* getAuthStatus({ profile: selectedProfile });

      yield* writeOutput(status, getOption(output), renderAuthStatus);
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authStatus"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authLogin = Command.make(
  "login",
  {
    open: openOption,
    output: outputOption,
    profile: profileOption,
    timeoutSeconds: timeoutSecondsOption,
    token: tokenOption,
    tokenStdin: tokenStdinOption,
  },
  ({ open, output, profile, timeoutSeconds, token: tokenPrompt, tokenStdin }) =>
    Effect.gen(function* () {
      if (tokenPrompt || tokenStdin) {
        if (tokenPrompt && tokenStdin) {
          return yield* new CliCommandInputError({
            message: "Use either `--token` or `--token-stdin` for `auth login`, not both.",
          });
        }

        if (open || Option.isSome(timeoutSeconds)) {
          return yield* new CliCommandInputError({
            message:
              "`--open` and `--timeout-seconds` apply to the device-link flow, not to `--token` or `--token-stdin`.",
          });
        }

        return yield* loginWithExistingToken({
          output,
          profile,
          source: tokenStdin ? "stdin" : "prompt",
        });
      }

      const runtimeService = yield* CliRuntime;

      const outputMode = normalizeOutputMode(
        getOption(output),
        runtimeService.isInteractiveTerminal,
      );

      const runtime = yield* resolveCliRuntimeConfig;
      const apiBaseUrl = runtime.apiBaseUrl;

      const selectedProfile = yield* resolveProfileOption(profile);

      const timeoutMs = Option.getOrElse(timeoutSeconds, () => 120) * 1000;
      const authFlow = yield* resolveAuthFlowConfig;

      const { code } = yield* provideSdk(
        { apiBaseUrl },
        sdk.auth.getCode({
          appId: authFlow.appId,
          clientName: authFlow.clientName,
        }),
      );

      const linkUrl = buildDeviceLinkUrl(code, authFlow.webAppUrl);
      const browserOpened = yield* open ? openBrowser(linkUrl) : Effect.succeed(false);

      const instructionMessage =
        outputMode === "terminal"
          ? renderAuthLoginTerminal({
              browserOpened,
              code,
              linkUrl,
            })
          : [
              browserOpened
                ? translate("cli.auth.login.autoOpened")
                : translate("cli.auth.login.directLinkPrompt"),
              linkUrl,
              `code: ${code}`,
              translate("cli.auth.login.waiting"),
            ].join("\n");

      yield* outputMode === "terminal"
        ? Console.log(instructionMessage)
        : runtimeService.writeStderr(`${instructionMessage}\n`);

      const deviceToken = waitForDeviceToken({
        code,
        timeoutMs,
        checkCodeMatch: (authCode) => provideSdk({ apiBaseUrl }, sdk.auth.checkCodeMatch(authCode)),
      });

      const token = yield* withTerminalLoader(
        {
          message: translate("cli.auth.login.waiting"),
          output: getOption(output),
        },
        outputMode === "terminal" && !browserOpened
          ? Effect.raceFirst(deviceToken, handleLoginKeys(linkUrl))
          : deviceToken,
      );

      const {
        configPath,
        profile: savedProfile,
        state,
      } = yield* savePersistedState({ apiBaseUrl, authMethod: "device", token }, undefined, {
        profile: selectedProfile,
      });

      yield* writeOutput(
        {
          apiBaseUrl: savedProfile
            ? (state.profiles?.[savedProfile]?.api_base_url ?? state.api_base_url)
            : state.api_base_url,
          authMethod: "device" as const,
          authenticated: true,
          browserOpened,
          configPath,
          profile: savedProfile,
          linkUrl,
        },
        getOption(output),
        (value) => renderAuthLoginSuccessTerminal(value),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authLogin"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authLogout = Command.make(
  "logout",
  { output: outputOption, profile: profileOption },
  ({ output, profile }) =>
    Effect.gen(function* () {
      const selectedProfile = yield* resolveProfileOption(profile);

      const {
        cleared,
        configPath,
        profile: clearedProfile,
      } = yield* clearPersistedState(undefined, {
        profile: selectedProfile,
      });

      yield* writeOutput(
        { cleared, configPath, profile: clearedProfile },
        getOption(output),
        (value) =>
          value.cleared
            ? translate("cli.auth.logout.cleared", { configPath: value.configPath })
            : value.profile
              ? translate("cli.auth.profiles.notFound", { profile: value.profile })
              : translate("cli.auth.logout.notFound", { configPath: value.configPath }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authLogout"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authPreview = Command.make(
  "preview",
  { code: previewCodeOption, open: openOption, output: outputOption },
  ({ code, open, output }) =>
    Effect.gen(function* () {
      const authFlow = yield* resolveAuthFlowConfig;

      const previewCode = yield* validateResourceIdentifier("`auth preview --code`", code);

      const linkUrl = buildDeviceLinkUrl(previewCode, authFlow.webAppUrl);

      yield* writeOutput(
        {
          browserOpened: open,
          code: previewCode,
          linkUrl,
        },
        getOption(output),
        renderAuthLoginTerminal,
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authPreview"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authApprove = Command.make(
  "approve",
  {
    code: approveCodeArgument,
    dryRun: dryRunOption,
    json: jsonOption,
    output: outputOption,
  },
  ({ code, dryRun, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          code: requireFlag(
            getOption(code),
            "Provide a device code or `--json` for `auth approve`.",
          ),
        }),
        json,
        schema: AuthApproveInputSchema,
      });

      const approvedCode = yield* validateResourceIdentifier(
        "`auth approve` code",
        input.code.trim(),
      );

      if (dryRun) {
        return yield* writeDryRunPlan("auth approve", { code: approvedCode }, getOption(output));
      }

      const result = yield* withAuthedSdk(({ sdk }) => sdk.auth.linkDevice(approvedCode));

      yield* writeOutput(result, getOption(output), (value) =>
        translate("cli.auth.approve.approved", { id: value.id, name: value.name }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authApprove"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(AuthApproveInputSchema),
    kind: "write",
  }),
);

const authProfilesList = Command.make("list", { output: outputOption }, ({ output }) =>
  Effect.gen(function* () {
    const result = yield* listProfiles();

    yield* writeOutput(result, getOption(output), (value) =>
      value.profiles.length === 0
        ? translate("cli.auth.profiles.empty")
        : value.profiles
            .map((profile) =>
              [
                profile.current ? "*" : "-",
                profile.name,
                profile.authenticated ? translate("cli.common.yes") : translate("cli.common.no"),
                profile.authMethod ?? translate("cli.common.none"),
                profile.apiBaseUrl,
              ].join("\t"),
            )
            .join("\n"),
    );
  }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authProfilesList"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authProfilesUse = Command.make(
  "use",
  { output: outputOption, profile: profileArgument },
  ({ output, profile }) =>
    Effect.gen(function* () {
      const result = yield* useProfile(yield* resolveProfileArgument(profile));

      yield* writeOutput(result, getOption(output), (value) =>
        translate("cli.auth.profiles.used", { profile: value.profile }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authProfilesUse"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authProfilesRemove = Command.make(
  "remove",
  { output: outputOption, profile: profileArgument },
  ({ output, profile }) =>
    Effect.gen(function* () {
      const result = yield* removeProfile(yield* resolveProfileArgument(profile));

      yield* writeOutput(result, getOption(output), (value) =>
        value.removed
          ? translate("cli.auth.profiles.removed", { profile: value.profile })
          : translate("cli.auth.profiles.notFound", { profile: value.profile }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.authProfilesRemove"), {
    auth: { required: false },
    capabilities: {
      dryRun: false,
      fieldSelection: false,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "auth",
  }),
);

const authProfiles = Command.make("profiles", {}, () => Effect.void).pipe(
  Command.withSubcommands([authProfilesList, authProfilesUse, authProfilesRemove]),
  Command.withDescription(translate("cli.metadata.authProfiles")),
);

export const authCommand = Command.make("auth", {}, () =>
  Console.log(translate("cli.root.chooseAuthSubcommand")),
).pipe(
  Command.withSubcommands([
    authStatus,
    authLogin,
    authLogout,
    authPreview,
    authApprove,
    authProfiles,
  ]),
  Command.withDescription(translate("cli.metadata.auth")),
);
