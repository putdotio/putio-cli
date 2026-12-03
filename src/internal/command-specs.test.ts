import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import { describe, expect, it } from "vite-plus/test";

import { describeCommandTree, withCommandMetadata } from "./command-specs.js";
import type { CommandMetadata } from "./command-specs.js";

const readMetadata = {
  auth: { required: true },
  capabilities: {
    dryRun: false,
    fieldSelection: true,
    rawJsonInput: false,
    streaming: false,
  },
  kind: "read",
} satisfies CommandMetadata;

const writeCapabilities = {
  dryRun: true,
  fieldSelection: false,
  rawJsonInput: true,
  streaming: false,
};

const writeMetadata = {
  auth: { required: true },
  capabilities: writeCapabilities,
  json: { kind: "object", properties: [] },
  kind: "write",
} satisfies CommandMetadata;

const writeMetadataWithoutSchema = {
  auth: { required: true },
  capabilities: writeCapabilities,
  kind: "write",
} satisfies CommandMetadata;

const fields = Flag.String("fields").pipe(Flag.optional);
const dryRun = Flag.Boolean("dry-run").pipe(Flag.withDefault(false));
const json = Flag.String("json").pipe(Flag.optional);

const tree = (command: Command.Command.Any) =>
  Command.make("putio").pipe(Command.withSubcommands([command]));

describe("describeCommandTree", () => {
  it("rejects a leaf command without metadata", () => {
    expect(() =>
      describeCommandTree(tree(Command.make("whoami", { fields }, () => Effect.void))),
    ).toThrow("Command `whoami` has no describe metadata.");
  });

  it("rejects duplicate command names", () => {
    const whoami = Command.make("whoami", { fields }, () => Effect.void).pipe(
      withCommandMetadata("Show the current user.", readMetadata),
    );

    expect(() =>
      describeCommandTree(Command.make("putio").pipe(Command.withSubcommands([whoami, whoami]))),
    ).toThrow("Duplicate CLI command metadata entry: whoami");
  });

  it("rejects capability drift between dry-run and fields metadata", () => {
    expect(() =>
      describeCommandTree(
        tree(
          Command.make("rename", { json }, () => Effect.void).pipe(
            withCommandMetadata("Rename.", writeMetadata),
          ),
        ),
      ),
    ).toThrow("advertises dry-run without a dry-run flag");

    expect(() =>
      describeCommandTree(
        tree(
          Command.make("whoami", {}, () => Effect.void).pipe(
            withCommandMetadata("Who.", readMetadata),
          ),
        ),
      ),
    ).toThrow("advertises field selection without a fields flag");
  });

  it("rejects raw JSON metadata without a matching schema and flag", () => {
    expect(() =>
      describeCommandTree(
        tree(
          Command.make("mkdir", { dryRun }, () => Effect.void).pipe(
            withCommandMetadata("Create.", writeMetadata),
          ),
        ),
      ),
    ).toThrow("advertises raw JSON input without a json flag");

    expect(() =>
      describeCommandTree(
        tree(
          Command.make("mkdir", { dryRun, json }, () => Effect.void).pipe(
            withCommandMetadata("Create.", writeMetadataWithoutSchema),
          ),
        ),
      ),
    ).toThrow("advertises raw JSON input without a JSON schema");
  });

  it("derives flags from the command tree", () => {
    expect(
      describeCommandTree(
        tree(
          Command.make(
            "whoami",
            { fields: fields.pipe(Flag.withDescription("Pick fields.")) },
            () => Effect.void,
          ).pipe(withCommandMetadata("Show the current user.", readMetadata)),
        ),
      ),
    ).toEqual([
      {
        ...readMetadata,
        command: "whoami",
        input: {
          flags: [
            {
              description: "Pick fields.",
              name: "fields",
              repeated: false,
              required: false,
              type: "string",
            },
          ],
        },
        purpose: "Show the current user.",
      },
    ]);
  });

  it("rejects page-all on a write command", () => {
    const pageAll = Flag.Boolean("page-all").pipe(Flag.withDefault(false));

    const clean = Command.make("clean", { dryRun, json, pageAll }, () => Effect.void).pipe(
      withCommandMetadata("Clean transfers.", writeMetadata),
    );

    expect(() => describeCommandTree(tree(clean))).toThrow(
      "Command metadata for `clean` uses page-all outside a read command.",
    );
  });

  it("rejects a flag type describe cannot express", () => {
    const ratio = Flag.Finite("ratio");

    const tune = Command.make("tune", { ratio }, () => Effect.void).pipe(
      withCommandMetadata("Tune playback.", readMetadata),
    );

    expect(() => describeCommandTree(tree(tune))).toThrow(
      "Command `tune` declares `ratio` with unsupported type",
    );
  });
});
