import { Cause, Effect, Exit, Fiber, Predicate } from "effect";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { makeCliRuntime, StdoutClosedError } from "./runtime.js";

class FakeOpenerProcess extends EventEmitter {
  readonly unref = vi.fn();

  constructor(readonly pid?: number) {
    super();
  }
}

const mockStdoutWrite = (onCallback: (callback: (error?: Error | null) => void) => void) =>
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encodingOrCallback, callback) => {
    const writeCallback = callback ?? encodingOrCallback;

    if (Predicate.isFunction(writeCallback)) {
      onCallback(writeCallback);
    }

    return false;
  });

describe("makeCliRuntime", () => {
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
    process.exitCode = originalExitCode;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
  });

  it("opens URLs with the right command for each platform", async () => {
    spawnMock.mockImplementation(() => {
      const child = new FakeOpenerProcess(123);
      queueMicrotask(() => child.emit("spawn"));

      return child;
    });

    const darwin = makeCliRuntime({ platform: "darwin" });
    const linux = makeCliRuntime({ platform: "linux" });
    const win32 = makeCliRuntime({ platform: "win32" });

    await Effect.runPromise(darwin.openExternal("https://app.put.io"));
    await Effect.runPromise(linux.openExternal("https://app.put.io"));
    await Effect.runPromise(win32.openExternal("https://app.put.io"));

    expect(spawnMock).toHaveBeenNthCalledWith(
      1,
      "open",
      ["https://app.put.io"],
      expect.objectContaining({ detached: true, signal: expect.any(AbortSignal), stdio: "ignore" }),
    );
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      "xdg-open",
      ["https://app.put.io"],
      expect.objectContaining({ detached: true, signal: expect.any(AbortSignal), stdio: "ignore" }),
    );
    expect(spawnMock).toHaveBeenNthCalledWith(
      3,
      "cmd",
      ["/c", "start", "", "https://app.put.io"],
      expect.objectContaining({ detached: true, signal: expect.any(AbortSignal), stdio: "ignore" }),
    );
  });

  it("returns false when opening a URL throws", async () => {
    spawnMock.mockImplementation(() => {
      throw new Error("boom");
    });

    const runtime = makeCliRuntime({ platform: "linux" });

    await expect(Effect.runPromise(runtime.openExternal("https://app.put.io"))).resolves.toBe(
      false,
    );
  });

  it("returns false when the opener emits an asynchronous spawn error", async () => {
    const child = new FakeOpenerProcess();
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit("error", new Error("missing opener")));

      return child;
    });

    const runtime = makeCliRuntime({ platform: "linux" });

    await expect(Effect.runPromise(runtime.openExternal("https://app.put.io"))).resolves.toBe(
      false,
    );
    expect(child.unref).not.toHaveBeenCalled();
  });

  it("aborts opener startup without leaving AbortError unhandled", async () => {
    const child = new FakeOpenerProcess();
    let spawnSignal: AbortSignal | undefined;
    spawnMock.mockImplementation((_file, _args, options: { signal: AbortSignal }) => {
      spawnSignal = options.signal;
      options.signal.addEventListener(
        "abort",
        () => queueMicrotask(() => child.emit("error", new Error("aborted"))),
        { once: true },
      );

      return child;
    });

    const runtime = makeCliRuntime({ platform: "linux" });
    const fiber = Effect.runFork(runtime.openExternal("https://app.put.io"));

    await Effect.runPromise(Fiber.interrupt(fiber));
    await Promise.resolve();

    expect(spawnSignal?.aborted).toBe(true);
    expect(child.listenerCount("error")).toBe(0);
    expect(child.listenerCount("spawn")).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
    expect(child.unref).not.toHaveBeenCalled();
  });

  it("waits for stdout write completion before producing more output", async () => {
    let complete: (() => void) | undefined;
    mockStdoutWrite((callback) => {
      complete = () => callback();
    });
    const fiber = Effect.runFork(makeCliRuntime().writeStdout("fixture output"));
    expect(fiber.pollUnsafe()).toBeUndefined();
    expect(complete).toBeDefined();
    complete?.();
    await Effect.runPromise(Fiber.join(fiber));
  });

  it("observes a failed write before removing its error listener", async () => {
    const before = process.stdout.listenerCount("error");
    const error = new Error("broken pipe");
    mockStdoutWrite((callback) => callback(error));
    const fiber = Effect.runFork(makeCliRuntime().writeStdout("fixture output"));
    process.stdout.emit("error", error);
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Failure");
    expect(process.stdout.listenerCount("error")).toBe(before);
  });

  it("reports a broken stdout pipe as a closed reader", async () => {
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    mockStdoutWrite((callback) => callback(error));
    const fiber = Effect.runFork(makeCliRuntime().writeStdout("fixture output"));
    process.stdout.emit("error", error);
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof StdoutClosedError).toBe(
      true,
    );
  });

  it("finishes callback-only failures after stdout has already closed", async () => {
    const before = process.stdout.listenerCount("error");

    const error = Object.assign(new Error("Cannot call write after a stream was destroyed"), {
      code: "ERR_STREAM_DESTROYED",
    });

    mockStdoutWrite((callback) => callback(error));
    const fiber = Effect.runFork(makeCliRuntime().writeStdout("fixture output"));
    await vi.runAllTimersAsync();
    expect(fiber.pollUnsafe()).toBeDefined();
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Failure");
    expect(process.stdout.listenerCount("error")).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("interrupts the wait without destroying stdout and cleans up when its write settles", async () => {
    let complete: (() => void) | undefined;
    const before = process.stdout.listenerCount("error");
    mockStdoutWrite((callback) => {
      complete = () => callback();
    });
    const fiber = Effect.runFork(makeCliRuntime().writeStdout("fixture output"));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(process.stdout.destroyed).toBe(false);
    complete?.();
    expect(process.stdout.listenerCount("error")).toBe(before);
  });

  it("starts and stops a spinner and clears the terminal line", async () => {
    spawnMock.mockReturnValue({ unref: vi.fn() });
    const writeSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const runtime = makeCliRuntime();

    const spinner = await Effect.runPromise(runtime.startSpinner("Loading"));

    expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining("Loading"));

    vi.advanceTimersByTime(160);
    await Effect.runPromise(spinner.stop);

    expect(writeSpy).toHaveBeenLastCalledWith("\r\u001b[K");
  });

  it("exposes process/path helpers through the runtime interface", async () => {
    const runtime = makeCliRuntime({
      argv: ["node", "putio", "version"],
      homeDirectory: "/tmp/putio-home",
      hostName: "putio-host",
    });

    await Effect.runPromise(runtime.setExitCode(7));

    expect(process.exitCode).toBe(7);
    await expect(Effect.runPromise(runtime.getHomeDirectory)).resolves.toBe("/tmp/putio-home");
    await expect(Effect.runPromise(runtime.getHostname)).resolves.toBe("putio-host");
    expect(runtime.joinPath("/tmp", "putio", "state.json")).toContain("putio");
    expect(runtime.dirname("/tmp/putio/state.json")).toBe("/tmp/putio");
    expect(runtime.argv).toEqual(["node", "putio", "version"]);
  });
});
