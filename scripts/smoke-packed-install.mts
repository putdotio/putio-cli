import { execFile as execFileCallback, execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { Option, Predicate, Schema } from "effect";

const AuthStatus = Schema.Struct({
  apiBaseUrl: Schema.String,
  authenticated: Schema.Boolean,
  profile: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
});

const ProfileList = Schema.Struct({
  defaultProfile: Schema.NullOr(Schema.String),
  profiles: Schema.Array(
    Schema.Struct({
      current: Schema.Boolean,
      name: Schema.String,
    }),
  ),
});

const LogoutResult = Schema.Struct({
  cleared: Schema.Boolean,
  profile: Schema.NullOr(Schema.String),
});

const RemoveResult = Schema.Struct({
  profile: Schema.String,
  removed: Schema.Boolean,
});

const UseResult = Schema.Struct({
  profile: Schema.String,
});

const TransfersList = Schema.Struct({
  cursor: Schema.NullOr(Schema.String),
  total: Schema.Finite,
  transfers: Schema.Array(Schema.Unknown),
});

const NpmPackageInventory = Schema.Array(
  Schema.Struct({
    version: Schema.optional(Schema.String),
  }),
);

const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.Literal("@putdotio/cli"),
    version: Schema.NonEmptyString,
    dependencies: Schema.Struct({ effect: Schema.String }),
  }),
);

const CliFailure = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});

const root = process.cwd();
const artifactsDir = join(root, ".artifacts");
const reportPath = join(artifactsDir, "smoke-packed-install.json");

rmSync(reportPath, { force: true });

const checkout = decodeManifest(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));

let installDir: string;
let configPath: string;
const commandTimeoutMs = 120_000;
const execFile = promisify(execFileCallback);

const mockApiSource = `
import { createServer } from "node:http";

let streamPages = 0;
const server = createServer((request, response) => {
  const fileId = Number(request.url?.split("/")[3]?.split("?")[0]);
  if (request.url?.startsWith("/v2/files/") && [400, 405].includes(fileId)) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(fileId === 400 ? "{" : "not JSON");
    return;
  }
  if (request.url?.startsWith("/v2/files/") && [401, 403, 404, 429].includes(fileId)) {
    response.writeHead(fileId, { "content-type": "application/json" });
    response.end(JSON.stringify({
      status: "ERROR", status_code: fileId === 403 ? 404 : fileId,
      error_type: "FIXTURE_ERROR", error_message: "Synthetic request failed",
      token: "never-expose-this-payload",
    }));
    return;
  }
  if (request.url === "/fixture/stream-count") {
    response.end(String(streamPages));
    return;
  }
  if (request.url?.startsWith("/v2/transfers/list") && request.url.includes("per_page=998")) {
    response.writeHead(429, { "content-type": "application/json", "retry-after": "42" });
    response.end("{");
    return;
  }
  if (request.url?.startsWith("/v2/transfers/list") && request.url.includes("per_page=999")) {
    if (request.method === "GET") streamPages = 0;
    request.resume();
    streamPages++;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "OK", total: 0, transfers: [], cursor: streamPages < 64 ? String(streamPages) + "x".repeat(131072) : null }));
    return;
  }
  if (request.url?.startsWith("/v2/oauth2/oob/code?")) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "OK", code: "fixture-code", qr_code_url: "https://example.invalid/qr" }));
    return;
  }
  if (request.url === "/v2/oauth2/oob/code/fixture-code") return;
  const isExpectedRequest =
    request.method === "GET" &&
    request.url?.startsWith("/v2/transfers/list?") === true &&
    request.headers.authorization === "Token packed-smoke-token";

  response.statusCode = isExpectedRequest ? 200 : 400;
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify(
      isExpectedRequest
        ? { cursor: null, status: "OK", total: 0, transfers: [] }
        : { error_message: "Unexpected packed-install request", error_type: "BAD_REQUEST" },
    ),
  );
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (typeof address !== "object" || address === null) process.exit(1);
  process.stdout.write(String(address.port) + "\\n");
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;

const run = (command: string, args: ReadonlyArray<string>) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });

const runPutioJson = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  binaryPath: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
): S["Type"] =>
  Schema.decodeUnknownSync(schema)(
    JSON.parse(
      execFileSync(binaryPath, args, {
        cwd: installDir,
        encoding: "utf8",
        env: {
          ...process.env,
          ...env,
          PUTIO_CLI_CONFIG_PATH: configPath,
        },
        stdio: "pipe",
        timeout: commandTimeoutMs,
      }),
    ),
  );

const assert = (condition: boolean, message: string) => {
  if (!condition) {
    throw new Error(message);
  }
};

const smokeStructuredErrors = (binaryPath: string, apiBaseUrl: string) => {
  for (const [id, httpStatus, apiStatus, errorType] of [
    [400, 404, 404, undefined],
    [405, 404, 404, undefined],
    [401, 401, 401, "FIXTURE_ERROR"],
    [403, 403, 404, "FIXTURE_ERROR"],
    [404, 404, 404, "FIXTURE_ERROR"],
    [429, 429, 429, "FIXTURE_ERROR"],
  ] as const) {
    const result = spawnSync(
      binaryPath,
      [
        "sdk",
        "call",
        "--json",
        JSON.stringify({ operation: "files.get", args: [{ id }] }),
        "--execute",
        "--output",
        "json",
      ],
      {
        cwd: installDir,
        encoding: "utf8",
        env: {
          ...process.env,
          PUTIO_CLI_API_BASE_URL: apiBaseUrl,
          PUTIO_CLI_CONFIG_PATH: configPath,
          PUTIO_CLI_TOKEN: "packed-smoke-token",
        },
        timeout: commandTimeoutMs,
      },
    );

    assert(
      result.status === 1 && result.stdout === "",
      "Expected structured failure on stderr only.",
    );
    const parsed: unknown = JSON.parse(result.stderr);

    if (!Predicate.hasProperty(parsed, "error")) {
      throw new Error("Missing error envelope.");
    }

    const error = parsed.error;

    if (!Predicate.isObjectOrArray(error)) {
      throw new Error("Missing error metadata.");
    }

    assert(
      "httpStatusCode" in error && error.httpStatusCode === httpStatus,
      "HTTP status was lost or conflated.",
    );
    assert("statusCode" in error && error.statusCode === apiStatus, "API status was lost.");
    assert(
      errorType === undefined
        ? !("errorType" in error)
        : "errorType" in error && error.errorType === errorType,
      "API error type was lost.",
    );
    assert(
      !("body" in error) && !result.stderr.includes("never-expose-this-payload"),
      "Raw error body leaked.",
    );
  }
};

const startMockApi = () => {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", mockApiSource], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const ready = new Promise<string>((resolve, reject) => {
    let stderr = "";
    let stdout = "";

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out starting the packed-install API server. ${stderr}`.trim()));
    }, 10_000);

    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Packed-install API server exited with code ${code}. ${stderr}`.trim()));
    });
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
      const newline = stdout.indexOf("\n");

      if (newline < 0) {
        return;
      }

      const port = Number(stdout.slice(0, newline));
      clearTimeout(timer);

      if (!Number.isInteger(port) || port <= 0) {
        child.kill();
        reject(new Error(`Expected the API server to report a valid port. ${stderr}`.trim()));

        return;
      }

      resolve(`http://127.0.0.1:${port}`);
    });
  });

  return { child, ready } as const;
};

const waitForExit = async (child: ChildProcess, timeoutMs: number) => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  return Promise.race([
    once(child, "exit").then(() => true),
    new Promise<false>((resolve) => {
      setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
};

const stopMockApi = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  child.kill("SIGTERM");

  if (await waitForExit(child, 2000)) {
    return;
  }

  child.kill("SIGKILL");

  if (!(await waitForExit(child, 2000))) {
    throw new Error(`Packed-install API server ${child.pid ?? "unknown"} did not stop.`);
  }
};

const decodeCliFailure = Schema.decodeUnknownOption(CliFailure);

const runPutioFailure = (
  binaryPath: string,
  args: ReadonlyArray<string>,
  configFile: string,
  env: Record<string, string> = {},
) => {
  const result = spawnSync(binaryPath, args, {
    cwd: installDir,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
      PUTIO_CLI_CONFIG_PATH: configFile,
    },
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });

  assert(result.error === undefined, `Expected the CLI process to start: ${result.error?.message}`);
  assert(result.status === 1, `Expected CLI failure exit code 1, received ${result.status}.`);

  const output = result.stdout.trim().length > 0 ? result.stdout : result.stderr;

  return Option.getOrThrowWith(
    decodeCliFailure(JSON.parse(output)),
    () => new Error("Expected the CLI failure to use the structured error contract."),
  ).error.message;
};

const sdkBodyFetchSource = `
import { writeFileSync } from "node:fs";
const statePath = process.env.PUTIO_SDK_BODY_STATE_PATH;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.pathname === "/v2/oauth2/oob/code") {
    return new Response(JSON.stringify({ status: "OK", code: "sdk-body-code", qr_code_url: "https://example.invalid/qr" }));
  }
  if (url.pathname !== "/v2/oauth2/oob/code/sdk-body-code") throw new Error("Unexpected SDK body fixture request");
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; value.enqueue(new TextEncoder().encode("{")); } });
  options.signal.addEventListener("abort", () => {
    writeFileSync(statePath, "aborted");
    controller.error(new Error("Synthetic body interruption"));
  }, { once: true });
  const response = new Response(body, { headers: { "content-type": "application/json" } });
  const json = response.json.bind(response);
  response.json = () => { writeFileSync(statePath, "reading"); return json(); };
  return response;
};
`;

const smokeSdkTransport = (binaryPath: string, apiBaseUrl: string) => {
  const env = {
    ...process.env,
    PUTIO_CLI_CONFIG_PATH: configPath,
    PUTIO_CLI_API_BASE_URL: apiBaseUrl,
    PUTIO_CLI_TOKEN: "packed-smoke-token",
  };

  const malformed = spawnSync(
    binaryPath,
    ["transfers", "list", "--per-page", "998", "--output", "json"],
    { cwd: installDir, encoding: "utf8", env, timeout: 5000 },
  );

  const malformedOutput = malformed.stdout + malformed.stderr;

  const malformedMetadata =
    malformed.error === undefined &&
    malformed.status === 1 &&
    malformedOutput.includes("Rate limited") &&
    malformedOutput.includes("42s");

  const preloadPath = join(installDir, "sdk-body-fetch.mjs");
  const statePath = join(installDir, "sdk-body-state.txt");
  writeFileSync(preloadPath, sdkBodyFetchSource);
  writeFileSync(statePath, "not-started");

  const interrupted = spawnSync(
    process.execPath,
    [
      "--import",
      preloadPath,
      binaryPath,
      "auth",
      "login",
      "--timeout-seconds",
      "1",
      "--output",
      "json",
    ],
    {
      cwd: installDir,
      encoding: "utf8",
      env: { ...env, PUTIO_CLI_TOKEN: "", PUTIO_SDK_BODY_STATE_PATH: statePath },
      timeout: 5000,
    },
  );

  const bodyReadAborted =
    interrupted.error === undefined &&
    interrupted.status === 1 &&
    readFileSync(statePath, "utf8") === "aborted";

  console.log(`Packed SDK proof: ${JSON.stringify({ malformedMetadata, bodyReadAborted })}`);
  assert(
    malformedMetadata,
    "Malformed HTTP 429 lost its rate-limit status or retry-after metadata.",
  );
  assert(bodyReadAborted, "Installed CLI deadline did not abort the active SDK response body.");
};

const smokeStdout = async (binaryPath: string, apiBaseUrl: string) => {
  const args = ["transfers", "list", "--page-all", "--per-page", "999", "--output", "ndjson"];

  const env = {
    ...process.env,
    PUTIO_CLI_CONFIG_PATH: configPath,
    PUTIO_CLI_API_BASE_URL: apiBaseUrl,
    PUTIO_CLI_TOKEN: "packed-smoke-token",
  };

  const child = spawn(binaryPath, args, {
    cwd: installDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const completed = new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", resolveExit);
  });

  try {
    const startedAt = Date.now();

    while (Number(await (await fetch(`${apiBaseUrl}/fixture/stream-count`)).text()) === 0) {
      assert(Date.now() - startedAt < 5000, "Streaming CLI never requested its first page.");
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 20);
      });
    }

    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 1000);
    });
    const pausedPages = Number(await (await fetch(`${apiBaseUrl}/fixture/stream-count`)).text());
    assert(
      pausedPages < 64,
      `Slow reader did not constrain page production: ${pausedPages}/64 pages produced while stdout was paused.`,
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    assert((await completed) === 0, `Streaming CLI failed: ${stderr}`);

    const pages = output
      .trim()
      .split("\n")
      .map((line) => {
        const page: unknown = JSON.parse(line);

        return page;
      });

    const lastPage = pages.at(-1);

    assert(
      pages.length === 64 && Predicate.hasProperty(lastPage, "cursor") && lastPage.cursor === null,
      "Streaming CLI did not drain all 64 NDJSON pages.",
    );
    console.log(
      `Packed stdout proof: ${pausedPages}/64 pages produced before reader resumed; all 64 drained.`,
    );
  } finally {
    clearTimeout(deadline);

    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }

    await completed;
  }

  const brokenPipe = spawn(binaryPath, args, {
    cwd: installDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const brokenDeadline = setTimeout(() => brokenPipe.kill("SIGKILL"), 5000);
  brokenPipe.stderr.resume();
  brokenPipe.stdout.once("data", () => brokenPipe.stdout.destroy());

  try {
    const closeArgs: Array<unknown> = await once(brokenPipe, "close");
    const [code, signal] = closeArgs;
    assert(
      code === 1 && signal === null,
      "Broken pipe did not terminate with the existing failure exit status.",
    );
  } finally {
    clearTimeout(brokenDeadline);

    if (brokenPipe.exitCode === null && brokenPipe.signalCode === null) {
      brokenPipe.kill("SIGKILL");
    }
  }
};

const smokeAuthProfiles = (binaryPath: string) => {
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        api_base_url: "https://api.put.io",
        default_profile: "human",
        profiles: {
          automation: {
            api_base_url: "https://staging.put.io",
            auth_token: "automation-token",
          },
          human: {
            auth_token: "human-token",
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  const defaultList = runPutioJson(ProfileList, binaryPath, [
    "auth",
    "profiles",
    "list",
    "--output",
    "json",
  ]);

  assert(
    defaultList.profiles.find((profile) => profile.name === "human")?.current === true,
    "Expected default profile `human` to be current.",
  );
  assert(
    defaultList.profiles.find((profile) => profile.name === "automation")?.current === false,
    "Expected `automation` not to be current before selection.",
  );

  const defaultStatus = runPutioJson(AuthStatus, binaryPath, [
    "auth",
    "status",
    "--output",
    "json",
  ]);

  assert(defaultStatus.authenticated, "Expected default profile status to be authenticated.");
  assert(defaultStatus.profile === "human", "Expected default status to use `human`.");
  assert(defaultStatus.source === "profile", "Expected default status source to be `profile`.");

  const envStatus = runPutioJson(AuthStatus, binaryPath, ["auth", "status", "--output", "json"], {
    PUTIO_CLI_PROFILE: "automation",
  });

  assert(envStatus.authenticated, "Expected env-selected profile status to be authenticated.");
  assert(envStatus.profile === "automation", "Expected env selection to use `automation`.");
  assert(
    envStatus.apiBaseUrl === "https://staging.put.io",
    "Expected env-selected profile to use its profile-specific API base URL.",
  );

  const useResult = runPutioJson(UseResult, binaryPath, [
    "auth",
    "profiles",
    "use",
    "automation",
    "--output",
    "json",
  ]);

  assert(
    useResult.profile === "automation",
    "Expected `profiles use` to select the `automation` profile.",
  );

  const selectedList = runPutioJson(ProfileList, binaryPath, [
    "auth",
    "profiles",
    "list",
    "--output",
    "json",
  ]);

  assert(
    selectedList.defaultProfile === "automation",
    "Expected `profiles use` to persist the `automation` profile as default.",
  );
  assert(
    selectedList.profiles.find((profile) => profile.name === "automation")?.current === true,
    "Expected the `automation` profile to be current after `profiles use`.",
  );

  const logoutResult = runPutioJson(LogoutResult, binaryPath, [
    "auth",
    "logout",
    "--profile",
    "automation",
    "--output",
    "json",
  ]);

  assert(logoutResult.cleared, "Expected profile logout to report a cleared token.");
  assert(logoutResult.profile === "automation", "Expected logout to report selected profile.");

  const automationAfterLogout = runPutioJson(AuthStatus, binaryPath, [
    "auth",
    "status",
    "--profile",
    "automation",
    "--output",
    "json",
  ]);

  assert(
    !automationAfterLogout.authenticated,
    "Expected the `automation` profile to be unauthenticated after logout.",
  );

  const humanAfterAutomationLogout = runPutioJson(AuthStatus, binaryPath, [
    "auth",
    "status",
    "--profile",
    "human",
    "--output",
    "json",
  ]);

  assert(
    humanAfterAutomationLogout.authenticated,
    "Expected the human profile to remain authenticated after automation logout.",
  );

  const removeResult = runPutioJson(RemoveResult, binaryPath, [
    "auth",
    "profiles",
    "remove",
    "human",
    "--output",
    "json",
  ]);

  assert(removeResult.removed, "Expected `profiles remove human` to report removal.");

  const finalList = runPutioJson(ProfileList, binaryPath, [
    "auth",
    "profiles",
    "list",
    "--output",
    "json",
  ]);

  assert(
    finalList.profiles.some((profile) => profile.name === "automation"),
    "Expected the `automation` profile to remain after removing human.",
  );
  assert(
    !finalList.profiles.some((profile) => profile.name === "human"),
    "Expected human profile to be removed.",
  );
};

let mockApiProcess: ChildProcess | undefined;
let createdInstallDir: string | undefined;
let interruptedBy: NodeJS.Signals | undefined;
const commandController = new AbortController();
const interruptHandlers = new Map<NodeJS.Signals, () => void>();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  const handler = () => {
    interruptedBy ??= signal;
    commandController.abort();
  };

  interruptHandlers.set(signal, handler);
  process.on(signal, handler);
}

const selectArchive = (installDir: string) => {
  const args = process.argv.slice(2);
  mkdirSync(artifactsDir, { recursive: true });

  if (args.length === 0) {
    run("pnpm", ["pack", "--pack-destination", installDir]);
    const files = readdirSync(installDir).filter((file) => file.endsWith(".tgz"));

    if (files.length !== 1 || !files[0]) {
      throw new Error("Expected `pnpm pack` to produce one tarball.");
    }

    return { tarball: join(installDir, files[0]), expectedVersion: checkout.version };
  }

  const [flag, ...paths] = args;

  if (paths[0] === "--") {
    paths.shift();
  }

  const [file] = paths;

  if (
    flag !== "--archive" ||
    paths.length !== 1 ||
    !file ||
    !file.endsWith(".tgz") ||
    !statSync(file).isFile()
  ) {
    throw new Error("Pass exactly one CLI tarball to test:archive.");
  }

  return { tarball: resolve(file), expectedVersion: process.env.VERSION ?? checkout.version };
};

let primaryError: unknown;
let cleanupError: unknown;

try {
  installDir = mkdtempSync(join(tmpdir(), "putio-cli-install-"));
  createdInstallDir = installDir;
  configPath = join(installDir, "putio-config.json");
  const { tarball, expectedVersion } = selectArchive(installDir);

  execFileSync("npm", ["install", "--ignore-scripts", "--no-package-lock", "--no-save", tarball], {
    cwd: installDir,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_cache: join(installDir, "npm-cache"),
    },
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });

  const binaryPath = join(installDir, "node_modules", ".bin", "putio");

  const packageDir = join(installDir, "node_modules/@putdotio/cli");

  for (const file of ["CONTRIBUTING.md", "assets/icon.png"]) {
    assert(statSync(join(packageDir, file)).size > 0, `Empty README dependency: ${file}`);
  }

  const installed = decodeManifest(
    JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")),
  );

  const expectedEffectVersion = installed.dependencies.effect;
  assert(installed.version === expectedVersion, `Expected CLI package version ${expectedVersion}.`);

  const decodeCommand = Schema.decodeUnknownSync(
    Schema.Struct({ binary: Schema.Literal("putio"), version: Schema.Literal(expectedVersion) }),
  );

  const versionOutput = execFileSync(binaryPath, ["version"], {
    cwd: installDir,
    encoding: "utf8",
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });

  decodeCommand(JSON.parse(versionOutput));

  const describeOutput = execFileSync(binaryPath, ["describe"], {
    cwd: installDir,
    encoding: "utf8",
    stdio: "pipe",
    timeout: commandTimeoutMs,
  });

  decodeCommand(JSON.parse(describeOutput));

  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import("@putdotio/cli");
       await import("@putdotio/cli/package.json", { with: { type: "json" } });
       import.meta.resolve("@putdotio/cli/bin");`,
    ],
    { cwd: installDir, encoding: "utf8", stdio: "pipe", timeout: commandTimeoutMs },
  );
  smokeAuthProfiles(binaryPath);

  const effectInventory = Schema.decodeUnknownSync(NpmPackageInventory)(
    JSON.parse(
      execFileSync("npm", ["query", '[name="effect"]', "--json"], {
        cwd: installDir,
        encoding: "utf8",
        stdio: "pipe",
        timeout: commandTimeoutMs,
      }),
    ),
  );

  const effectVersions = effectInventory.flatMap((entry) =>
    entry.version === undefined ? [] : [entry.version],
  );

  assert(
    effectVersions.length === 1 && effectVersions[0] === expectedEffectVersion,
    `Expected the package to install one Effect ${expectedEffectVersion} runtime, received ${effectVersions.join(", ")}.`,
  );

  const mockApi = startMockApi();
  mockApiProcess = mockApi.child;
  const mockApiBaseUrl = await mockApi.ready;

  const transfers = Schema.decodeUnknownSync(TransfersList)(
    JSON.parse(
      (
        await execFile(binaryPath, ["transfers", "list", "--output", "json"], {
          cwd: installDir,
          encoding: "utf8",
          env: {
            ...process.env,
            PUTIO_CLI_API_BASE_URL: mockApiBaseUrl,
            PUTIO_CLI_CONFIG_PATH: configPath,
            PUTIO_CLI_TOKEN: "packed-smoke-token",
          },
          signal: commandController.signal,
          timeout: commandTimeoutMs,
        })
      ).stdout,
    ),
  );

  assert(transfers.transfers.length === 0, "Expected the SDK-backed transfer list to be empty.");
  assert(transfers.cursor === null, "Expected the SDK-backed transfer list cursor to be null.");
  assert(transfers.total === 0, "Expected the SDK-backed transfer list total to be zero.");

  smokeStructuredErrors(binaryPath, mockApiBaseUrl);
  smokeSdkTransport(binaryPath, mockApiBaseUrl);
  await smokeStdout(binaryPath, mockApiBaseUrl);

  const stateBeforeLogin = readFileSync(configPath, "utf8");
  const loginStartedAt = Date.now();

  const timedOutLogin = spawnSync(
    binaryPath,
    ["auth", "login", "--timeout-seconds", "1", "--output", "json"],
    {
      cwd: installDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PUTIO_CLI_CONFIG_PATH: configPath,
        PUTIO_CLI_API_BASE_URL: mockApiBaseUrl,
        PUTIO_CLI_TOKEN: "",
      },
      timeout: 5000,
    },
  );

  assert(
    timedOutLogin.error === undefined && timedOutLogin.status === 1,
    "Expected installed login to exit with failure before the process timeout.",
  );
  assert(
    Date.now() - loginStartedAt >= 1000 && timedOutLogin.stderr.includes("Device login failed"),
    "Expected the pending poll to reach its deadline and retain the localized auth-flow error.",
  );
  assert(
    readFileSync(configPath, "utf8") === stateBeforeLogin,
    "Timed-out login changed persisted auth state.",
  );

  const missingAuthMessage = runPutioFailure(
    binaryPath,
    ["whoami", "--fields", "auth", "--output", "json"],
    join(installDir, "missing-config.json"),
  );

  assert(
    missingAuthMessage.includes("Set PUTIO_CLI_TOKEN or run `putio auth login`."),
    "Expected missing authentication to include an actionable recovery step.",
  );

  const invalidConfigMessage = runPutioFailure(
    binaryPath,
    ["auth", "status", "--output", "json"],
    join(installDir, "invalid-config.json"),
    { PUTIO_CLI_API_BASE_URL: "not-a-url" },
  );

  assert(
    invalidConfigMessage.includes("Expected a valid absolute URL"),
    "Expected invalid configuration to identify the malformed URL.",
  );

  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        proofs: [
          "packaged-install",
          "version",
          "describe",
          "public-exports",
          "single-effect-runtime",
          "authenticated-sdk-request",
          "malformed-http-metadata",
          "structured-http-api-error-status",
          "sdk-response-body-interruption",
          "auth-poll-deadline",
          "stdout-backpressure",
          "stdout-broken-pipe",
          "auth-profile-round-trip",
          "missing-auth-failure",
          "invalid-config-failure",
        ],
        status: "passed",
        tarball: basename(tarball),
      },
      null,
      2,
    )}\n`,
  );
} catch (error) {
  primaryError = error;
} finally {
  if (mockApiProcess !== undefined) {
    try {
      await stopMockApi(mockApiProcess);
    } catch (error) {
      cleanupError = error;
    }
  }

  if (createdInstallDir !== undefined) {
    rmSync(createdInstallDir, { force: true, recursive: true });
  }

  for (const [signal, handler] of interruptHandlers) {
    process.off(signal, handler);
  }
}

if (interruptedBy !== undefined) {
  if (cleanupError !== undefined) {
    console.error("Packed-install cleanup failed:", cleanupError);
  }

  process.exitCode = interruptedBy === "SIGINT" ? 130 : 143;
} else if (primaryError !== undefined) {
  if (cleanupError !== undefined) {
    console.error("Packed-install cleanup failed:", cleanupError);
  }

  throw primaryError;
} else if (cleanupError !== undefined) {
  throw cleanupError;
}
