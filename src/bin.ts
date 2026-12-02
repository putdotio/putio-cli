#!/usr/bin/env node

import { NodeRuntime } from "@effect/platform-node";

import { bootstrapCrashReporting } from "./internal/crash-reporting.js";
import { main } from "./internal/main.js";

NodeRuntime.runMain(main(bootstrapCrashReporting().reporter));
