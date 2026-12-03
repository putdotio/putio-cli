import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { BaseTransportOptions, ErrorEvent, Event, EventEnvelope } from "@sentry/core";
import {
  captureEvent,
  createEnvelope,
  createTransport,
  flush,
  initAndBind,
  parseEnvelope,
  serializeEnvelope,
} from "@sentry/core";
import { ServerRuntimeClient } from "@sentry/core/server";
import type { ServerRuntimeClientOptions } from "@sentry/core/server";
import { Context, Layer, Option, Predicate, Result, Schema } from "effect";
import packageJson from "../../package.json";

import { buildConfigPath } from "./config.js";
import { installCrashBoundary } from "./crash-boundary.js";
import type { CrashBoundaryOptions } from "./crash-boundary.js";
import { loadCrashReportingConfig } from "./crash-reporting-config.js";
import type { CrashReportingConfig } from "./crash-reporting-config.js";
import { ENV_CLI_CONFIG_PATH, ENV_XDG_CONFIG_HOME } from "./env.js";
import { parsePersistedConfig } from "./state.js";

export const CRASH_REPORTING_FLUSH_TIMEOUT_MS = 250;
const CRASH_REPORTING_REQUEST_TIMEOUT_MS = 200;

const SENTRY_ENVIRONMENT = "production";
const SENTRY_RELEASE = `@putdotio/cli@${packageJson.version}`;
const SENTRY_MESSAGE = "Unexpected CLI failure";

const CrashKindSchema = Schema.Literals([
  "effect_defect",
  "uncaught_exception",
  "unhandled_rejection",
]);

export type CrashKind = typeof CrashKindSchema.Type;

type CrashReportingDisabledReason =
  | "build_configuration_unavailable"
  | "configuration_unavailable"
  | "initialization_failed"
  | "persisted_opt_out";

export type CrashReportingPreference =
  | { readonly disabled: false }
  | {
      readonly disabled: true;
      readonly reason: "configuration_unavailable" | "persisted_opt_out";
    };

export type CrashReportingDecision =
  | { readonly enabled: true }
  | { readonly enabled: false; readonly reason: CrashReportingDisabledReason };

export type CrashReporterService = {
  readonly decision: CrashReportingDecision;
  readonly capture: (kind: CrashKind) => Promise<void>;
};

type CrashSentryOptions = {
  readonly beforeSend: (event: Event) => ErrorEvent;
  readonly dsn: string;
  readonly environment: string;
  readonly release: string;
  readonly sanitizeEnvelope: (body: string | Uint8Array) => string | Uint8Array | undefined;
};

export type SentryAdapter = {
  readonly captureEvent: typeof captureEvent;
  readonly flush: typeof flush;
  readonly init: (options: CrashSentryOptions) => void;
};

type CrashFetch = (url: string, init: RequestInit) => Promise<Response>;

export const sendCrashRequest = async (
  options: BaseTransportOptions,
  body: string | Uint8Array,
  request: CrashFetch = fetch,
) => {
  const response = await request(options.url, {
    body,
    headers: options.headers,
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(CRASH_REPORTING_REQUEST_TIMEOUT_MS),
  });

  return {
    headers: {
      "retry-after": response.headers.get("retry-after"),
      "x-sentry-rate-limits": response.headers.get("x-sentry-rate-limits"),
    },
    statusCode: response.status,
  };
};

const makeFetchTransport = (
  options: BaseTransportOptions,
  sanitizeEnvelope: CrashSentryOptions["sanitizeEnvelope"],
) =>
  createTransport(options, ({ body }) => {
    const sanitizedBody = sanitizeEnvelope(body);

    return sanitizedBody === undefined
      ? Promise.reject(new Error("Crash-reporting envelope rejected."))
      : sendCrashRequest(options, sanitizedBody);
  });

const sentryAdapter: SentryAdapter = {
  captureEvent,
  flush,
  init: ({ sanitizeEnvelope, ...options }) => {
    initAndBind<ServerRuntimeClient, ServerRuntimeClientOptions>(ServerRuntimeClient, {
      ...options,
      attachStacktrace: false,
      integrations: [],
      maxBreadcrumbs: 0,
      platform: "node",
      sendClientReports: false,
      stackParser: () => [],
      transport: (transportOptions) => makeFetchTransport(transportOptions, sanitizeEnvelope),
    });
  },
};

const optionalTrimmedValue = (value: string | undefined) => {
  const trimmed = value?.trim();

  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

export const loadCrashReportingPreference = (
  options: {
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly homePath?: string;
    readonly readConfig?: (path: string) => string;
  } = {},
): CrashReportingPreference => {
  const environment = options.environment ?? process.env;

  const configPath = buildConfigPath({
    explicitConfigPath: optionalTrimmedValue(environment[ENV_CLI_CONFIG_PATH]),
    homePath: options.homePath ?? homedir(),
    joinPath: join,
    xdgConfigHome: optionalTrimmedValue(environment[ENV_XDG_CONFIG_HOME]),
  });

  let rawConfig: string;

  try {
    rawConfig = (options.readConfig ?? ((path) => readFileSync(path, "utf8")))(configPath);
  } catch (error) {
    return Predicate.hasProperty(error, "code") && error.code === "ENOENT"
      ? { disabled: false }
      : { disabled: true, reason: "configuration_unavailable" };
  }

  return Result.match(parsePersistedConfig(rawConfig), {
    onFailure: () => ({ disabled: true, reason: "configuration_unavailable" }),
    onSuccess: (config) =>
      config.telemetry_disabled === true
        ? { disabled: true, reason: "persisted_opt_out" }
        : { disabled: false },
  });
};

export const resolveCrashReporting = (
  preference: CrashReportingPreference = { disabled: false },
): CrashReportingDecision =>
  preference.disabled ? { enabled: false, reason: preference.reason } : { enabled: true };

export const sanitizeCrashEvent = (event: Event, kind: CrashKind): ErrorEvent => ({
  environment: SENTRY_ENVIRONMENT,
  event_id: event.event_id,
  fingerprint: [SENTRY_MESSAGE, kind],
  level: "fatal",
  logger: "putio-cli.crash-reporting",
  message: SENTRY_MESSAGE,
  platform: "node",
  release: SENTRY_RELEASE,
  tags: {
    component: "cli",
    failure_kind: kind,
  },
  timestamp: event.timestamp,
  type: undefined,
});

const EnvelopeCrashEvent = Schema.Struct({
  event_id: Schema.Unknown,
  tags: Schema.Struct({
    failure_kind: CrashKindSchema,
  }),
});

const decodeEnvelopeCrashEvent = Schema.decodeUnknownOption(EnvelopeCrashEvent);

export const sanitizeCrashEnvelope = (
  body: string | Uint8Array,
  expected: {
    readonly eventId: string;
    readonly kind: CrashKind;
    readonly timestamp: number;
  },
): string | Uint8Array | undefined => {
  try {
    const [headers, items] = parseEnvelope(body);
    const item = items.length === 1 ? items[0] : undefined;

    const itemEvent =
      item?.[0].type === "event"
        ? Option.getOrUndefined(decodeEnvelopeCrashEvent(item[1]))
        : undefined;

    if (
      headers.event_id !== expected.eventId ||
      itemEvent?.event_id !== expected.eventId ||
      itemEvent.tags.failure_kind !== expected.kind
    ) {
      return undefined;
    }

    const event = sanitizeCrashEvent(
      { event_id: expected.eventId, timestamp: expected.timestamp },
      expected.kind,
    );

    return serializeEnvelope(
      createEnvelope<EventEnvelope>(
        {
          event_id: expected.eventId,
          sent_at: new Date(expected.timestamp * 1000).toISOString(),
        },
        [[{ type: "event" }, event]],
      ),
    );
  } catch {
    return undefined;
  }
};

const waitForFlush = async (flush: () => Promise<boolean>) => {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      flush(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, CRASH_REPORTING_FLUSH_TIMEOUT_MS);
      }),
    ]);
  } catch {
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
};

const disabledReporter = (reason: CrashReportingDisabledReason): CrashReporterService => ({
  capture: () => Promise.resolve(),
  decision: { enabled: false, reason },
});

export const makeCrashReporter = (
  options: {
    readonly config?: CrashReportingConfig;
    readonly createEventIdentity?: () => { readonly eventId: string; readonly timestamp: number };
    readonly preference?: CrashReportingPreference;
    readonly sentry?: SentryAdapter;
  } = {},
): CrashReporterService => {
  const decision = resolveCrashReporting(options.preference);

  if (!decision.enabled) {
    return disabledReporter(decision.reason);
  }

  const config = options.config ?? loadCrashReportingConfig();

  if (config === undefined) {
    return disabledReporter("build_configuration_unavailable");
  }

  const sentry = options.sentry ?? sentryAdapter;

  let pendingEvent:
    | {
        readonly eventId: string;
        readonly kind: CrashKind;
        readonly timestamp: number;
      }
    | undefined;

  try {
    sentry.init({
      beforeSend: (event) => sanitizeCrashEvent(event, pendingEvent?.kind ?? "uncaught_exception"),
      dsn: config.dsn,
      environment: SENTRY_ENVIRONMENT,
      release: SENTRY_RELEASE,
      sanitizeEnvelope: (body) =>
        pendingEvent === undefined ? undefined : sanitizeCrashEnvelope(body, pendingEvent),
    });
  } catch {
    return disabledReporter("initialization_failed");
  }

  let captured = false;

  return {
    capture: async (kind) => {
      if (captured) {
        return;
      }

      captured = true;

      try {
        const identity = (
          options.createEventIdentity ??
          (() => ({
            eventId: randomUUID().replaceAll("-", ""),
            timestamp: Date.now() / 1000,
          }))
        )();

        pendingEvent = { ...identity, kind };
        sentry.captureEvent(
          sanitizeCrashEvent(
            { event_id: pendingEvent.eventId, timestamp: pendingEvent.timestamp },
            kind,
          ),
        );
        await waitForFlush(() => sentry.flush(CRASH_REPORTING_FLUSH_TIMEOUT_MS));
      } catch {
      } finally {
        pendingEvent = undefined;
      }
    },
    decision,
  };
};

export class CliCrashReporter extends Context.Service<CliCrashReporter, CrashReporterService>()(
  "@putdotio/cli/CliCrashReporter",
) {}

export const CrashReportingDisabledLive = Layer.succeed(
  CliCrashReporter,
  disabledReporter("configuration_unavailable"),
);

export const bootstrapCrashReporting = (
  options: {
    readonly boundary?: CrashBoundaryOptions;
    readonly config?: CrashReportingConfig;
    readonly loadPreference?: () => CrashReportingPreference;
    readonly sentry?: SentryAdapter;
  } = {},
) => {
  let preference: CrashReportingPreference;

  try {
    preference = (options.loadPreference ?? loadCrashReportingPreference)();
  } catch {
    preference = { disabled: true, reason: "configuration_unavailable" };
  }

  const reporter = makeCrashReporter({
    config: options.config,
    preference,
    sentry: options.sentry,
  });

  const remove = installCrashBoundary(reporter, options.boundary);

  return { remove, reporter };
};
