import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Effect, Option, Predicate, Result, Schema } from "effect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import packageJson from "../package.json";
import { runCli as executeCli } from "./cli.js";
import { makeCliAppLayer } from "./internal/app-layer.js";
import { makeCliRuntime } from "./internal/runtime.js";

const decodeFailureMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.Unknown }));

const failureText = (result: CliExecution["result"]) =>
  Result.match(result, {
    onFailure: (failure) =>
      Option.match(decodeFailureMessage(failure), {
        onNone: () => JSON.stringify(failure),
        onSome: ({ message }) => String(message),
      }),
    onSuccess: () => "",
  });

type CliExecution = {
  readonly result: Result.Result<void, unknown>;
  readonly stderr: string;
  readonly stdout: string;
};

const parseCapturedText = (args: ReadonlyArray<unknown>) =>
  args
    .map((value) => (Predicate.isString(value) ? value : JSON.stringify(value)))
    .join(" ")
    .trim();

const parseJsonOutput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const DescribedCommandsSchema = Schema.Array(
  Schema.Struct({
    command: Schema.String,
    input: Schema.Struct({
      json: Schema.optional(
        Schema.Struct({
          properties: Schema.optional(
            Schema.Array(Schema.Struct({ name: Schema.String, required: Schema.Boolean })),
          ),
        }),
      ),
    }),
  }),
);

const PersistedProfileSelectionSchema = Schema.fromJsonString(
  Schema.Struct({ default_profile: Schema.optional(Schema.String) }),
);

type CliRunOptions = {
  readonly configContents?: string;
  readonly env?: Record<string, string>;
  readonly isSingleExecutable?: boolean;
};

const runProcessArgv = async (
  processArgv: ReadonlyArray<string>,
  options: CliRunOptions = {},
): Promise<CliExecution & { readonly configPath: string }> => {
  const configDir = await mkdtemp(join(tmpdir(), "putio-cli-parser-"));
  onTestFinished(() => rm(configDir, { force: true, recursive: true }));
  const configPath = join(configDir, "config.json");
  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];

  const consoleLogSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
    stdoutChunks.push(parseCapturedText(args));
  });

  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
    stderrChunks.push(parseCapturedText(args));
  });

  try {
    if (options.configContents !== undefined) {
      await writeFile(configPath, options.configContents, "utf8");
    }

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.result(
          executeCli(processArgv).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                ...options.env,
                PUTIO_CLI_CONFIG_PATH: configPath,
                XDG_CONFIG_HOME: configDir,
              }),
            ),
            Effect.provide(
              makeCliAppLayer(
                makeCliRuntime({
                  argv: processArgv,
                  homeDirectory: configDir,
                  isSingleExecutable: options.isSingleExecutable,
                  writeStdout: (message) => {
                    stdoutChunks.push(message.trim());
                  },
                }),
              ),
            ),
          ),
        ),
      ),
    );

    return {
      configPath,
      result,
      stderr: stderrChunks.join("\n"),
      stdout: stdoutChunks.join("\n"),
    };
  } finally {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  }
};

const runCli = (argv: ReadonlyArray<string>, options?: CliRunOptions) =>
  runProcessArgv(["node", "putio", ...argv.slice(1)], options);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cli argv parsing", () => {
  it("renders the root help successfully", async () => {
    const { result, stdout } = await runCli(["putio"]);

    expect(result._tag).toBe("Success");
    expect(stdout).toContain("Use `putio describe` or `putio --help`.");
  });

  it.each(["", "auth", "auth profiles", "files"])(
    "describes every subcommand in putio %s --help",
    async (path) => {
      const { result, stdout } = await runCli([
        "putio",
        ...path.split(" ").filter((part) => part.length > 0),
        "--help",
      ]);

      const subcommands = stdout
        .split("SUBCOMMANDS")[1]
        ?.split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      expect(result._tag).toBe("Success");
      expect(subcommands?.length).toBeGreaterThan(0);
      expect(subcommands?.filter((line) => !/\S\s{2,}\S/.test(line))).toEqual([]);
    },
  );

  it("persists the telemetry opt-out", async () => {
    const { configPath, result, stdout } = await runCli([
      "putio",
      "telemetry",
      "disable",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toEqual({ configPath, enabled: false });
    await expect(readFile(configPath, "utf8")).resolves.toContain('"telemetry_disabled": true');
  });

  it("persists the telemetry opt-out despite unrelated invalid API configuration", async () => {
    const { configPath, result, stdout } = await runCli(
      ["putio", "telemetry", "disable", "--output", "json"],
      { env: { PUTIO_CLI_API_BASE_URL: "not-a-url" } },
    );

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toEqual({ configPath, enabled: false });
    await expect(readFile(configPath, "utf8")).resolves.toContain('"telemetry_disabled": true');
  });

  it("renders the global version without double-prefixing", async () => {
    const { result, stdout } = await runCli(["putio", "--version"]);

    expect(result._tag).toBe("Success");
    expect(stdout).toBe(`putio v${packageJson.version}`);
  });

  it("accepts argv that already starts at the CLI binary", async () => {
    const { result, stdout } = await runProcessArgv(["putio", "--version"]);

    expect(result._tag).toBe("Success");
    expect(stdout).toBe(`putio v${packageJson.version}`);
  });

  it("accepts SEA argv that repeats the CLI binary path", async () => {
    const { result, stdout } = await runProcessArgv([
      "/opt/putio/bin/putio",
      "/opt/putio/bin/putio",
      "--version",
    ]);

    expect(result._tag).toBe("Success");
    expect(stdout).toBe(`putio v${packageJson.version}`);
  });

  it("accepts SEA argv regardless of the executable name", async () => {
    const { result, stdout } = await runProcessArgv(
      ["/opt/putio/bin/putio-darwin-arm64", "./putio-darwin-arm64", "version", "--output", "json"],
      { isSingleExecutable: true },
    );

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({ version: packageJson.version });
  });

  it("renders describe as machine-readable json", async () => {
    const { result, stdout } = await runCli(["putio", "describe"]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      binary: "putio",
      output: {
        defaultInteractive: "text",
        defaultNonInteractive: "json",
        internalRenderers: ["json", "terminal", "ndjson"],
      },
    });
    expect(parseJsonOutput(stdout).commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          auth: { required: true },
          capabilities: expect.objectContaining({
            dryRun: false,
            fieldSelection: true,
            rawJsonInput: false,
          }),
          command: "files list",
          input: expect.objectContaining({
            flags: expect.arrayContaining([
              expect.objectContaining({
                name: "fields",
                type: "string",
              }),
              expect.objectContaining({
                defaultValue: false,
                name: "page-all",
                type: "boolean",
              }),
            ]),
          }),
          kind: "read",
        }),
      ]),
    );

    const commands = Schema.decodeUnknownSync(DescribedCommandsSchema)(
      parseJsonOutput(stdout).commands,
    );

    const mkdir = commands.find((entry) => entry.command === "files mkdir");
    const deleteFiles = commands.find((entry) => entry.command === "files delete");
    const sdkCall = commands.find((entry) => entry.command === "sdk call");
    const upload = commands.find((entry) => entry.command === "files upload");
    const authApprove = commands.find((entry) => entry.command === "auth approve");
    const startFromSet = commands.find((entry) => entry.command === "files start-from set");

    expect(mkdir?.input.json?.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "name", required: true }),
        expect.objectContaining({ name: "parent_id", required: false }),
      ]),
    );
    expect(deleteFiles?.input.json?.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "ids", required: true }),
        expect.objectContaining({ name: "skip_trash", required: false }),
      ]),
    );
    expect(sdkCall?.input.json?.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "args", required: false }),
        expect.objectContaining({ name: "operation", required: true }),
      ]),
    );
    expect(upload?.input.json?.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "path", required: true }),
        expect.objectContaining({ name: "file_name", required: false }),
        expect.objectContaining({ name: "parent_id", required: false }),
      ]),
    );
    expect(authApprove?.input.json?.properties).toEqual([
      expect.objectContaining({ name: "code", required: true }),
    ]);
    expect(startFromSet?.input.json?.properties).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "file_id", required: true }),
        expect.objectContaining({ name: "time", required: true }),
      ]),
    );
  });

  it("accepts an explicit output mode on describe", async () => {
    const { result, stdout } = await runCli(["putio", "describe", "--output", "json"]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      binary: "putio",
      output: {
        defaultNonInteractive: "json",
      },
    });
  });

  it("renders auth preview as json without hitting the API", async () => {
    const { result, stdout } = await runCli([
      "putio",
      "auth",
      "preview",
      "--code",
      "PUTIO1",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      browserOpened: false,
      code: "PUTIO1",
      linkUrl: "https://app.put.io/link?code=PUTIO1",
    });
  });

  it("renders auth status as json without a configured token", async () => {
    const { result, stdout } = await runCli(["putio", "auth", "status", "--output", "json"]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      apiBaseUrl: "https://api.put.io",
      authenticated: false,
      defaultProfile: null,
      profile: null,
      source: null,
    });
  });

  it("defaults to json output for non-interactive auth status", async () => {
    const { result, stdout } = await runCli(["putio", "auth", "status"]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      apiBaseUrl: "https://api.put.io",
      authenticated: false,
      defaultProfile: null,
      profile: null,
      source: null,
    });
  });

  it("renders auth profiles list as json", async () => {
    const { result, stdout } = await runCli([
      "putio",
      "auth",
      "profiles",
      "list",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Success");
    expect(parseJsonOutput(stdout)).toMatchObject({
      defaultProfile: null,
      profiles: [],
    });
  });

  it("rejects invalid env profile selection for auth profiles list", async () => {
    const { result } = await runCli(["putio", "auth", "profiles", "list", "--output", "json"], {
      env: {
        PUTIO_CLI_PROFILE: "bad/name",
      },
    });

    expect(result._tag).toBe("Failure");

    expect(failureText(result)).toContain("Invalid auth profile `bad/name`");
  });

  it("uses and removes profiles against an isolated config path", async () => {
    const initialConfig = JSON.stringify({
      api_base_url: "https://api.put.io",
      profiles: {
        automation: {
          auth_token: "profile-token",
        },
      },
    });

    const useResult = await runCli(
      ["putio", "auth", "profiles", "use", "automation", "--output", "json"],
      {
        configContents: initialConfig,
      },
    );

    expect(useResult.result._tag).toBe("Success");
    expect(parseJsonOutput(useResult.stdout)).toMatchObject({
      profile: "automation",
    });

    const afterUse = Schema.decodeSync(PersistedProfileSelectionSchema)(
      await readFile(useResult.configPath, "utf8"),
    );

    expect(afterUse.default_profile).toBe("automation");

    const removeResult = await runCli(
      ["putio", "auth", "profiles", "remove", "automation", "--output", "json"],
      {
        configContents: await readFile(useResult.configPath, "utf8"),
      },
    );

    expect(removeResult.result._tag).toBe("Success");
    expect(parseJsonOutput(removeResult.stdout)).toMatchObject({
      profile: "automation",
      removed: true,
    });

    await expect(readFile(removeResult.configPath, "utf8")).rejects.toThrow();
  });

  it("accepts repeated file ids for move and reaches auth resolution", async () => {
    const { result } = await runCli([
      "putio",
      "files",
      "move",
      "--id",
      "1",
      "--id",
      "2",
      "--parent-id",
      "3",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");

    expect(failureText(result)).toContain("No put.io token is configured");
    expect(failureText(result)).not.toContain("not a integer");
  });

  it("accepts repeated file ids for delete and reaches auth resolution", async () => {
    const { result } = await runCli([
      "putio",
      "files",
      "delete",
      "--id",
      "1",
      "--id",
      "2",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");

    expect(failureText(result)).toContain("No put.io token is configured");
    expect(failureText(result)).not.toContain("not a integer");
  });

  it("accepts repeated transfer ids for cancel and reaches auth resolution", async () => {
    const { result } = await runCli([
      "putio",
      "transfers",
      "cancel",
      "--id",
      "1",
      "--id",
      "2",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");

    expect(failureText(result)).toContain("No put.io token is configured");
    expect(failureText(result)).not.toContain("not a integer");
  });

  it("accepts repeated download-link ids and reaches auth resolution", async () => {
    const { result } = await runCli([
      "putio",
      "download-links",
      "create",
      "--id",
      "1",
      "--id",
      "2",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");

    expect(failureText(result)).toContain("No put.io token is configured");
    expect(failureText(result)).not.toContain("not a integer");
  });

  it("still rejects invalid repeated integer input", async () => {
    const { result, stderr, stdout } = await runCli([
      "putio",
      "files",
      "move",
      "--id",
      "1",
      "--id",
      "nope",
      "--parent-id",
      "3",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");

    expect(`${stdout}\n${stderr}\n${failureText(result)}`).toContain(
      "Expected `--id` values to be integers",
    );
  });

  it("keeps structured parser failures machine-readable", async () => {
    const { result, stderr, stdout } = await runCli([
      "putio",
      "files",
      "list",
      "--parent-id",
      "foo",
      "--output",
      "json",
    ]);

    expect(result._tag).toBe("Failure");
    expect(stdout).toBe("");
    expect(stderr).toBe("");

    expect(failureText(result)).toContain("Invalid value for flag --parent-id");
    expect(failureText(result)).not.toContain("Help requested");
  });

  it("rejects whitespace-only JSON names before write dry-runs", async () => {
    const mkdir = await runCli([
      "putio",
      "files",
      "mkdir",
      "--json",
      '{"parent_id":1,"name":"   "}',
      "--dry-run",
      "--output",
      "json",
    ]);

    const rename = await runCli([
      "putio",
      "files",
      "rename",
      "--json",
      '{"file_id":1,"name":"   "}',
      "--dry-run",
      "--output",
      "json",
    ]);

    expect(mkdir.result._tag).toBe("Failure");
    expect(rename.result._tag).toBe("Failure");

    expect(failureText(mkdir.result)).toContain("Expected `--json` to match");
    expect(failureText(rename.result)).toContain("Expected `--json` to match");
  });
});
