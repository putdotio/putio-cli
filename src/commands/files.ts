import { Argument, Command, Flag } from "effect/cli";
import { Effect, Option, Schema } from "effect";

import {
  decodeIntegerArgument,
  repeatedIntegerOption,
  dryRunOption,
  fieldsOption,
  getOption,
  IdSchema,
  NonEmptyIdsSchema,
  ParentIdSchema,
  jsonOption,
  outputOption,
  pageAllOption,
  requireEntries,
  requireFlag,
  requireText,
  resolveMutationInput,
  resolveReadOutputControls,
  validateLocalPathInput,
  validateNameLikeInput,
  withAuthedSdk,
  withAuthedUploadSdk,
  writeDryRunPlan,
  writeReadOutput,
  writeReadPages,
  NonBlankStringSchema,
} from "../internal/command.js";
import { jsonInputSpecFromSchema, withCommandMetadata } from "../internal/command-specs.js";
import type { CommandMetadata } from "../internal/command-specs.js";
import { translate } from "../i18n/index.js";
import { inspectLocalUpload, openLocalUploadBlob } from "../internal/local-upload.js";
import { withTerminalLoader } from "../internal/loader-service.js";
import { writeOutput } from "../internal/output-service.js";
import { renderFilesTerminal } from "../internal/terminal/files-terminal.js";

const parentIdOption = Flag.Int("parent-id").pipe(Flag.optional);
const perPageOption = Flag.Int("per-page").pipe(Flag.optional);
const queryOption = Flag.String("query");
const fileIdsOption = repeatedIntegerOption("id");
const contentTypeOption = Flag.String("content-type").pipe(Flag.optional);
const hiddenOption = Flag.Boolean("hidden").pipe(Flag.withDefault(false));
const skipTrashOption = Flag.Boolean("skip-trash").pipe(Flag.withDefault(false));

const fileTypeChoices = [
  "FOLDER",
  "FILE",
  "AUDIO",
  "VIDEO",
  "IMAGE",
  "ARCHIVE",
  "PDF",
  "TEXT",
  "SWF",
] as const;

const fileTypeOption = Flag.Literals("file-type", fileTypeChoices).pipe(Flag.optional);

const fileSortChoices = [
  "NAME_ASC",
  "NAME_DESC",
  "SIZE_ASC",
  "SIZE_DESC",
  "DATE_ASC",
  "DATE_DESC",
  "MODIFIED_ASC",
  "MODIFIED_DESC",
  "TYPE_ASC",
  "TYPE_DESC",
  "WATCH_ASC",
  "WATCH_DESC",
] as const;

const sortByOption = Flag.Literals("sort-by", fileSortChoices).pipe(Flag.optional);
const optionalFileIdOption = Flag.Int("id").pipe(Flag.optional);
const optionalFileNameOption = Flag.String("name").pipe(Flag.optional);
const uploadPathOption = Flag.String("path").pipe(Flag.optional);
const uploadFileNameOption = Flag.String("file-name").pipe(Flag.optional);

const hlsOriginalOption = Flag.Boolean("original").pipe(
  Flag.withDescription("Serve the original file instead of the MP4 conversion."),
  Flag.withDefault(false),
);

const hlsMaxSubtitleCountOption = Flag.Int("max-subtitle-count").pipe(Flag.optional);
const hlsSubtitleLanguageOption = Flag.String("subtitle-language").pipe(Flag.atLeast(0));

const hlsFileIdArgument = Argument.Int("file-id");
const startFromFileIdArgument = Argument.Int("file-id");
const optionalStartFromFileIdArgument = startFromFileIdArgument.pipe(Argument.optional);
const optionalStartFromTimeArgument = Argument.Int("seconds").pipe(Argument.optional);

const NonNegativeIntegerSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const FilesMkdirInputSchema = Schema.Struct({
  name: NonBlankStringSchema,
  parent_id: Schema.optional(ParentIdSchema),
});

const FilesRenameInputSchema = Schema.Struct({
  file_id: IdSchema,
  name: NonBlankStringSchema,
});

const FilesDeleteInputSchema = Schema.Struct({
  ids: NonEmptyIdsSchema,
  skip_trash: Schema.optional(Schema.Boolean),
});

const FilesMoveInputSchema = Schema.Struct({
  ids: NonEmptyIdsSchema,
  parent_id: ParentIdSchema,
});

const FilesUploadInputSchema = Schema.Struct({
  file_name: Schema.optional(NonBlankStringSchema),
  parent_id: Schema.optional(ParentIdSchema),
  path: NonBlankStringSchema,
});

const FilesStartFromSetInputSchema = Schema.Struct({
  file_id: IdSchema,
  time: NonNegativeIntegerSchema,
});

const FilesStartFromResetInputSchema = Schema.Struct({
  file_id: IdSchema,
});

export const renderFileUploadedTerminal = (
  value:
    | { readonly type: "file"; readonly file: { readonly id: number; readonly name: string } }
    | {
        readonly type: "transfer";
        readonly transfer: { readonly id: number; readonly name: string };
      },
) =>
  value.type === "file"
    ? translate("cli.files.terminal.uploadedFile", {
        id: value.file.id,
        name: value.file.name,
      })
    : translate("cli.files.terminal.uploadedTransfer", {
        id: value.transfer.id,
        name: value.transfer.name,
      });

export const renderFileCreatedTerminal = (value: {
  readonly id: number;
  readonly name: string;
  readonly parent_id: number | null;
}) =>
  translate("cli.files.terminal.created", {
    id: value.id,
    name: value.name,
    parentId: value.parent_id ?? translate("cli.common.none"),
  });

export const renderFileRenamedTerminal = (value: {
  readonly fileId: number;
  readonly name: string;
}) => translate("cli.files.terminal.renamed", { fileId: value.fileId, name: value.name });

export const renderFilesDeletedTerminal = (value: {
  readonly ids: ReadonlyArray<number>;
  readonly skipped: number;
  readonly skipTrash: boolean;
}) =>
  [
    translate("cli.files.terminal.deleted", { ids: value.ids.join(", ") }),
    translate("cli.files.terminal.skipped", { count: value.skipped }),
    value.skipTrash ? translate("cli.files.terminal.skipTrashEnabled") : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

export const renderFilesMovedTerminal = (value: {
  readonly ids: ReadonlyArray<number>;
  readonly parentId: number;
  readonly errors: ReadonlyArray<{
    readonly id: number;
    readonly error_type: string;
    readonly status_code: number;
  }>;
}) =>
  [
    translate("cli.files.terminal.moved", {
      ids: value.ids.join(", "),
      parentId: value.parentId,
    }),
    value.errors.length === 0
      ? ""
      : [
          translate("cli.files.terminal.moveErrors", { count: value.errors.length }),
          ...value.errors.map((error) =>
            translate("cli.files.terminal.moveErrorLine", {
              errorType: error.error_type,
              fileId: error.id,
              statusCode: error.status_code,
            }),
          ),
        ].join("\n"),
  ]
    .filter((line) => line.length > 0)
    .join("\n");

const filesList = Command.make(
  "list",
  {
    fields: fieldsOption,
    output: outputOption,
    pageAll: pageAllOption,
    parentId: parentIdOption,
    perPage: perPageOption,
    contentType: contentTypeOption,
    hidden: hiddenOption,
    fileType: fileTypeOption,
    sortBy: sortByOption,
  },
  ({ fields, output, pageAll, parentId, perPage, contentType, hidden, fileType, sortBy }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
        pageAll,
      });

      const parent = Option.getOrElse(parentId, () => 0);
      const perPageValue = Option.getOrElse(perPage, () => 20);

      const query = {
        content_type: Option.getOrUndefined(contentType),
        file_type: Option.getOrUndefined(fileType),
        hidden: hidden ? 1 : undefined,
        per_page: perPageValue,
        sort_by: Option.getOrUndefined(sortBy),
        total: 1,
      } as const;

      yield* withAuthedSdk(({ sdk }) =>
        Effect.gen(function* () {
          const result = yield* withTerminalLoader(
            {
              message: translate("cli.files.command.loading"),
              output: controls.output,
            },
            sdk.files.list(parent, query),
          );

          yield* writeReadPages({
            command: "files list",
            continueWithCursor: (cursor) => sdk.files.continue(cursor, { per_page: perPageValue }),
            controls,
            initial: result,
            itemKey: "files",
            renderTerminalValue: renderFilesTerminal,
          });
        }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesList"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: true,
    },
    kind: "read",
  }),
);

const filesMkdir = Command.make(
  "mkdir",
  {
    dryRun: dryRunOption,
    json: jsonOption,
    output: outputOption,
    parentId: parentIdOption,
    name: optionalFileNameOption,
  },
  ({ dryRun, output, parentId, name, json }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.map(
          requireText(getOption(name), "Provide `--name` or `--json` for `files mkdir`."),
          (value) => ({ name: value, parent_id: getOption(parentId) }),
        ),
        json,
        schema: FilesMkdirInputSchema,
      });

      yield* validateNameLikeInput("`files mkdir --name`", input.name);

      if (dryRun) {
        return yield* writeDryRunPlan("files mkdir", input, getOption(output));
      }

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.creatingFolder", { name: input.name }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.files.createFolder(input)),
      );

      yield* writeOutput(result, getOption(output), renderFileCreatedTerminal);
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesMkdir"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesMkdirInputSchema, [
      "`name` rejects control characters and path traversal segments like `../` or `%2e`.",
    ]),
    kind: "write",
  }),
);

const filesUpload = Command.make(
  "upload",
  {
    dryRun: dryRunOption,
    fileName: uploadFileNameOption,
    json: jsonOption,
    output: outputOption,
    parentId: parentIdOption,
    path: uploadPathOption,
  },
  ({ dryRun, fileName, json, output, parentId, path }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.gen(function* () {
          const flagFileName = getOption(fileName);

          return {
            file_name:
              flagFileName === undefined
                ? undefined
                : yield* requireText(
                    flagFileName,
                    "Expected `files upload --file-name` to be a non-empty string.",
                  ),
            parent_id: getOption(parentId),
            path: yield* requireText(
              getOption(path),
              "Provide `--path` or `--json` for `files upload`.",
            ),
          };
        }),
        json,
        schema: FilesUploadInputSchema,
      });

      if (input.file_name !== undefined) {
        yield* validateNameLikeInput("`files upload --file-name`", input.file_name);
      }

      yield* validateLocalPathInput("`files upload --path`", input.path);

      const prepared = yield* inspectLocalUpload(input.path);

      const resolvedFileName = yield* validateNameLikeInput(
        "`files upload --file-name`",
        input.file_name ?? prepared.fileName,
      );

      const plan = {
        file_name: resolvedFileName,
        parent_id: input.parent_id,
        path: input.path,
        size: prepared.size,
      };

      if (dryRun) {
        return yield* writeDryRunPlan("files upload", plan, getOption(output));
      }

      const file = yield* openLocalUploadBlob(prepared.path);

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.uploading", { name: resolvedFileName }),
          output: getOption(output),
        },
        withAuthedUploadSdk(({ sdk }) =>
          sdk.files.upload({
            file,
            fileName: resolvedFileName,
            parentId: input.parent_id,
          }),
        ),
      );

      yield* writeOutput(result, getOption(output), renderFileUploadedTerminal);
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesUpload"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesUploadInputSchema, [
      "`path` must resolve to a readable regular file.",
      "`file_name` rejects control characters and path traversal segments like `../` or `%2e`.",
    ]),
    kind: "write",
  }),
);

const filesRename = Command.make(
  "rename",
  {
    dryRun: dryRunOption,
    id: optionalFileIdOption,
    json: jsonOption,
    name: optionalFileNameOption,
    output: outputOption,
  },
  ({ dryRun, id, name, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          file_id: requireFlag(getOption(id), "Provide `--id` or `--json` for `files rename`."),
          name: requireText(getOption(name), "Provide `--name` or `--json` for `files rename`."),
        }),
        json,
        schema: FilesRenameInputSchema,
      });

      yield* validateNameLikeInput("`files rename --name`", input.name);

      if (dryRun) {
        return yield* writeDryRunPlan("files rename", input, getOption(output));
      }

      yield* withTerminalLoader(
        {
          message: translate("cli.files.command.renaming", { id: input.file_id, name: input.name }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.files.rename(input)),
      );

      yield* writeOutput(
        { fileId: input.file_id, name: input.name },
        getOption(output),
        renderFileRenamedTerminal,
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesRename"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesRenameInputSchema, [
      "`name` rejects control characters and path traversal segments like `../` or `%2e`.",
    ]),
    kind: "write",
  }),
);

const filesDelete = Command.make(
  "delete",
  {
    dryRun: dryRunOption,
    id: fileIdsOption,
    json: jsonOption,
    output: outputOption,
    skipTrash: skipTrashOption,
  },
  ({ dryRun, id, json, output, skipTrash }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.map(
          requireEntries(id, "Provide at least one `--id` or `--json` for `files delete`."),
          (ids) => ({ ids, skip_trash: skipTrash }),
        ),
        json,
        schema: FilesDeleteInputSchema,
      }).pipe(
        Effect.map((value) => ({
          ids: value.ids,
          skipTrash: value.skip_trash ?? false,
        })),
      );

      if (dryRun) {
        return yield* writeDryRunPlan("files delete", input, getOption(output));
      }

      const result = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.deleting", { count: input.ids.length }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.files.delete(input.ids, { skipTrash: input.skipTrash })),
      );

      yield* writeOutput(
        {
          ids: input.ids,
          skipTrash: input.skipTrash,
          skipped: result.skipped,
        },
        getOption(output),
        renderFilesDeletedTerminal,
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesDelete"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesDeleteInputSchema),
    kind: "write",
  }),
);

const filesMove = Command.make(
  "move",
  {
    dryRun: dryRunOption,
    id: fileIdsOption,
    json: jsonOption,
    output: outputOption,
    parentId: parentIdOption,
  },
  ({ dryRun, id, json, output, parentId }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          ids: requireEntries(id, "Provide at least one `--id` or `--json` for `files move`."),
          parent_id: requireFlag(
            getOption(parentId),
            "Provide `--parent-id` or `--json` for `files move`.",
          ),
        }),
        json,
        schema: FilesMoveInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("files move", input, getOption(output));
      }

      const errors = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.moving", {
            count: input.ids.length,
            parentId: input.parent_id,
          }),
          output: getOption(output),
        },
        withAuthedSdk(({ sdk }) => sdk.files.move(input.ids, input.parent_id)),
      );

      yield* writeOutput(
        {
          errors,
          ids: input.ids,
          parentId: input.parent_id,
        },
        getOption(output),
        renderFilesMovedTerminal,
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesMove"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesMoveInputSchema),
    kind: "write",
  }),
);

const searchCommandBase = Command.make(
  "search",
  {
    fields: fieldsOption,
    output: outputOption,
    pageAll: pageAllOption,
    perPage: perPageOption,
    query: queryOption,
  },
  ({ fields, output, pageAll, perPage, query }) =>
    Effect.gen(function* () {
      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
        pageAll,
      });

      const perPageValue = Option.getOrElse(perPage, () => 20);

      const searchQuery = {
        per_page: perPageValue,
        query,
      } as const;

      yield* withAuthedSdk(({ sdk }) =>
        Effect.gen(function* () {
          const result = yield* withTerminalLoader(
            {
              message: translate("cli.files.command.searching", { query }),
              output: controls.output,
            },
            sdk.files.search(searchQuery),
          );

          yield* writeReadPages({
            command: "files search",
            continueWithCursor: (cursor) =>
              sdk.files.continueSearch(cursor, { per_page: perPageValue }),
            controls,
            initial: result,
            itemKey: "files",
            renderTerminalValue: renderFilesTerminal,
          });
        }),
      );
    }),
);

const searchMetadata = {
  auth: { required: true },
  capabilities: {
    dryRun: false,
    fieldSelection: true,
    rawJsonInput: false,
    streaming: true,
  },
  kind: "read",
} satisfies CommandMetadata;

const filesSearch = searchCommandBase.pipe(
  withCommandMetadata(translate("cli.metadata.filesSearch"), searchMetadata),
);

const filesStartFromGet = Command.make(
  "get",
  {
    fields: fieldsOption,
    fileId: startFromFileIdArgument,
    output: outputOption,
  },
  ({ fields, fileId, output }) =>
    Effect.gen(function* () {
      const validatedFileId = yield* decodeIntegerArgument(
        IdSchema,
        fileId,
        "Expected `files start-from get` file-id to be a positive integer.",
      );

      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
      });

      const startFrom = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.loadingStartFrom", { fileId: validatedFileId }),
          output: controls.output,
        },
        withAuthedSdk(({ sdk }) => sdk.files.getStartFrom(validatedFileId)),
      );

      const result = {
        file_id: validatedFileId,
        start_from: startFrom,
      };

      yield* writeReadOutput({
        command: "files start-from get",
        controls,
        renderTerminalValue: (value) =>
          translate("cli.files.terminal.startFrom", {
            fileId: value.file_id,
            seconds: value.start_from,
          }),
        value: result,
      });
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesStartFromGet"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "read",
  }),
);

const filesStartFromSet = Command.make(
  "set",
  {
    dryRun: dryRunOption,
    fileId: optionalStartFromFileIdArgument,
    json: jsonOption,
    output: outputOption,
    seconds: optionalStartFromTimeArgument,
  },
  ({ dryRun, fileId, json, output, seconds }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          file_id: decodeIntegerArgument(
            IdSchema,
            getOption(fileId),
            "Provide a positive file-id or `--json` for `files start-from set`.",
          ),
          time: decodeIntegerArgument(
            NonNegativeIntegerSchema,
            getOption(seconds),
            "Provide non-negative seconds or `--json` for `files start-from set`.",
          ),
        }),
        json,
        schema: FilesStartFromSetInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("files start-from set", input, getOption(output));
      }

      const result = yield* withAuthedSdk(({ sdk }) => sdk.files.setStartFrom(input));

      yield* writeOutput(
        {
          file_id: input.file_id,
          start_from: input.time,
          ...result,
        },
        getOption(output),
        () =>
          translate("cli.files.terminal.startFromSet", {
            fileId: input.file_id,
            seconds: input.time,
          }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesStartFromSet"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesStartFromSetInputSchema),
    kind: "write",
  }),
);

const filesStartFromReset = Command.make(
  "reset",
  {
    dryRun: dryRunOption,
    fileId: optionalStartFromFileIdArgument,
    json: jsonOption,
    output: outputOption,
  },
  ({ dryRun, fileId, json, output }) =>
    Effect.gen(function* () {
      const input = yield* resolveMutationInput({
        fromFlags: Effect.all({
          file_id: decodeIntegerArgument(
            IdSchema,
            getOption(fileId),
            "Provide a positive file-id or `--json` for `files start-from reset`.",
          ),
        }),
        json,
        schema: FilesStartFromResetInputSchema,
      });

      if (dryRun) {
        return yield* writeDryRunPlan("files start-from reset", input, getOption(output));
      }

      const result = yield* withAuthedSdk(({ sdk }) => sdk.files.resetStartFrom(input.file_id));

      yield* writeOutput(
        {
          file_id: input.file_id,
          start_from: 0,
          ...result,
        },
        getOption(output),
        () => translate("cli.files.terminal.startFromReset", { fileId: input.file_id }),
      );
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesStartFromReset"), {
    auth: { required: true },
    capabilities: {
      dryRun: true,
      fieldSelection: false,
      rawJsonInput: true,
      streaming: false,
    },
    json: jsonInputSpecFromSchema(FilesStartFromResetInputSchema),
    kind: "write",
  }),
);

const filesHlsManifest = Command.make(
  "hls-manifest",
  {
    fields: fieldsOption,
    fileId: hlsFileIdArgument,
    maxSubtitleCount: hlsMaxSubtitleCountOption,
    original: hlsOriginalOption,
    output: outputOption,
    subtitleLanguages: hlsSubtitleLanguageOption,
  },
  ({ fields, fileId, maxSubtitleCount, original, output, subtitleLanguages }) =>
    Effect.gen(function* () {
      const validatedFileId = yield* decodeIntegerArgument(
        IdSchema,
        fileId,
        "Expected `files hls-manifest` file-id to be a positive integer.",
      );

      const controls = yield* resolveReadOutputControls({
        fields,
        output: getOption(output),
      });

      const languages = subtitleLanguages.map((value) => value.trim()).filter(Boolean);

      const manifest = yield* withTerminalLoader(
        {
          message: translate("cli.files.command.loadingHlsManifest", { fileId: validatedFileId }),
          output: controls.output,
        },
        withAuthedSdk(({ sdk }) =>
          Effect.flatMap(
            sdk.account.getInfo({ download_token: 1 }),
            ({ download_token: downloadToken }) =>
              sdk.files.getHlsMasterPlaylist(validatedFileId, {
                downloadToken,
                maxSubtitleCount: Option.getOrUndefined(maxSubtitleCount),
                playOriginal: original,
                subtitleLanguages: languages.length > 0 ? languages : undefined,
              }),
          ),
        ),
      );

      const result = {
        file_id: validatedFileId,
        manifest,
        original,
      };

      yield* writeReadOutput({
        command: "files hls-manifest",
        controls,
        renderTerminalValue: (value) => value.manifest,
        value: result,
      });
    }),
).pipe(
  withCommandMetadata(translate("cli.metadata.filesHlsManifest"), {
    auth: { required: true },
    capabilities: {
      dryRun: false,
      fieldSelection: true,
      rawJsonInput: false,
      streaming: false,
    },
    kind: "read",
  }),
);

const filesStartFrom = Command.make("start-from", {}, () => Effect.void).pipe(
  Command.withSubcommands([filesStartFromGet, filesStartFromSet, filesStartFromReset]),
  Command.withDescription(translate("cli.metadata.filesStartFrom")),
);

export const searchCommand = searchCommandBase.pipe(
  withCommandMetadata(translate("cli.metadata.search"), searchMetadata),
);

export const filesCommand = Command.make("files", {}, () => Effect.void).pipe(
  Command.withSubcommands([
    filesList,
    filesSearch,
    filesMkdir,
    filesUpload,
    filesRename,
    filesMove,
    filesDelete,
    filesHlsManifest,
    filesStartFrom,
  ]),
  Command.withDescription(translate("cli.metadata.files")),
);
