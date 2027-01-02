/**
 * `@ein/client` — the module-facing API, and the only thing module code may import.
 *
 * Modules are meant to be distributable from their own repositories, so they cannot depend on
 * core internals. `@ein/exec` is not that boundary: it re-exports the `Cmd` implementation,
 * the exec manager and the execution manager — roughly a thousand lines of machinery a module
 * has no business seeing. This file is the boundary, and it is deliberately small.
 *
 * It is sized to what modules actually use rather than to what core happens to expose: on the
 * command object only `sys.vfs` and `sys.devices`, never `bufferManager`, `routerManager` or
 * `execManager`. Widening any of this is additive and safe; narrowing it is not.
 *
 * Core keeps importing `@ein/exec` internally. The two are expected to diverge: this one is
 * a published contract with a version, that one is whatever core needs today.
 */

import type { Access } from '../lib/access/types.ts';
import type { ResourceHandleIf } from '../registries/types.ts';
import type { EchoMode } from '../managers/shell/readline/mod.ts';
import type { ModuleVFS } from '../vfs/node-vfs.ts';
import type { CmdSpec } from '../managers/exec/spec.ts';
import type { Input } from '../managers/exec/command-input.ts';
import type { ModuleDevices } from '../managers/devices/types.ts';

/**
 * What a module sees of `SystemCore`.
 *
 * `vfs`, and `devices` for a module that drives devices. A module reaching for the buffer or router
 * managers is a design smell that should surface as a type error rather than as a working
 * import — the shell is the intended route to anything else. The VFS is core's `ModuleVFS`,
 * exported here as `NodeVFS`: without the store's lifecycle, mounting, the pool worker's side and
 * the storage administration core's own `NodeVFS` adds, which change with core's storage work.
 */
export type ModuleSystemCore = {
  vfs: ModuleVFS;
  /** The devices under `/dev`: registering a driver, and the writes a driver makes. */
  devices?: ModuleDevices;
};

/**
 * The command object handed to a module command.
 *
 * A structural subset of core's `Command` (`src/managers/exec/command.ts`), so the real `Cmd`
 * instance satisfies it without adaptation. Dropped on purpose: `login`/`logout` (auth is not a
 * module's business), `setRawMode`/`resize`/`onResize` (terminal control belongs to
 * interactive builtins), `kill`/`onSignal`/`signal`/`interruptSignal` and
 * `init`/`dispose` (process lifecycle is the execution manager's), and `id`/`parentId`/`opts`/
 * `detached`/`forground`/`stdinId`.
 *
 * Note there is no `flags`: flags are parsed from `args` with `parseArgs` from `@ein/client`.
 */
export interface Command {
  readonly sys: ModuleSystemCore;

  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly access: Access;
  readonly name: string;
  readonly args: string[];
  /** True when the caller wants machine-readable output. */
  readonly json: boolean;
  readonly tty: boolean;
  readonly rows: number;
  readonly cols: number;
  readonly interrupted: boolean;

  readonly stdout: ResourceHandleIf;
  readonly stderr: ResourceHandleIf;
  /** Stdin, read as bytes, lines or text: `for await (const line of cmd.stdin.lines())`. */
  readonly stdin: Input;
  openStdin(): Promise<ResourceHandleIf>;

  /** Call `handler` on a terminating signal; at once if the command is already interrupted. */
  onInterrupt(handler: (() => void) | null): void;

  /**
   * Ask on the terminal and read the answer. A command with no terminal (no `tty`) is not asked: it
   * fails at once with `<name>: no terminal to answer on; <instead>`, `instead` saying how to give
   * the answer without one (`add --force`).
   */
  prompt(prompt?: string, echoMode?: EchoMode, instead?: string): Promise<string>;
  write(data: string): Promise<void>;
  writeLn(data: string): Promise<void>;
  writeJSON(data: any, pretty?: boolean): Promise<void>;
  writeYAML(data: any): Promise<void>;
  writeError(data: string): Promise<void>;

  /**
   * Say how much of its work the command has done, from 0 to 1. A pipeline step shows the last
   * value beside the step while it runs; elsewhere it goes nowhere. For work that takes minutes:
   * what the fraction counts is the command's own business.
   */
  progress(fraction: number): void;

  /**
   * This command as it acts for the decision `decision`, a ULID the caller made (`Access.decision`):
   * its `access`, and what it runs with `execute` and `executeInline`, record that id with every
   * write, so all of a decision can be read back from the audit trail. With `cause`, the id of an
   * audit record, the writes also say what they were made because of. A script run
   * with `executeInline` is then run in a subshell. The rest is this command itself.
   */
  forDecision(decision: string, cause?: string): Command;

  /**
   * Run a script and capture its output. Quote interpolated paths with `shq`; text a command takes
   * as `-` goes in as `stdin`, which the script reads as its stdin. Past `timeoutMs` the script is
   * stopped and the result has `timedOut` set.
   */
  execute(script: string, opts?: { timeoutMs?: number; stdin?: string }): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
  /** Run a script inline, streaming its output to this command's stdout/stderr. */
  executeInline(script: string): Promise<number>;
}

/** Every module command returns its exit code. */
export type CmdReturn = Promise<number>;

/** A module command: a default-exported function carrying a `spec`. */
export type CmdFunction = ((cmd: Command) => CmdReturn) & {
  spec: CmdSpec;
};

export type { ArgCompleteType, CmdArgDef, CmdEffect, CmdFlagDef, CmdSpec, CmdWordDef, FlagCompleteType } from '../managers/exec/spec.ts';
export type { Input } from '../managers/exec/command-input.ts';

/** Whether a shell line changes anything, from its parse and the commands' specs. See `effect.ts`. */
export { commandsIn, judgeLine, type Judgement, type SpecLookup } from '../managers/exec/effect.ts';
/**
 * A command's spec as a tool schema, and a tool call back as the line to run.
 *
 * Exported here because a module is where an agent lives: the assistant offers the archive's
 * commands to a model, and generating that offer from each command's own spec is what keeps
 * the two from drifting. See `src/managers/exec/tool-schema.ts`.
 */
export { toolCallToCommandLine, toolSchema } from '../managers/exec/tool-schema.ts';
export type { ToolParameterSchema, ToolSchema } from '../managers/exec/tool-schema.ts';

/* Access and permissions */
export type { Access, AccessLevel } from '../lib/access/types.ts';
export { ADMIN_ACCESS } from '../lib/access/constants.ts';
/** Whether a uid in an access list is a share link's rather than an account's. */
export { isLinkUid } from '../lib/access/constants.ts';
/** The group everyone with an account is in, but those kept out of it. */
export { USERS_GID } from '../lib/access/constants.ts';
/** The attr naming the attributes of a node that someone who has not signed in reads: the VFS keeps the others from them. */
export { VISITOR_ATTRS_ATTR } from '../lib/access/constants.ts';
/** Who a node is shared with, as far as the folders it is in let them get to it: for showing who sees it. */
export { reachedOwnership } from '../lib/access/reached-ownership.ts';
export { isAdmin, isVisitor, nodeOwnership, verifyAccess, withoutShowAs } from '../lib/access/verify-access.ts';
/** The access an account signs in with, for work done on its behalf: `accessOfUser(vfs, access, username)`. */
export { accessOfUser } from '../lib/auth/member-gids.ts';
/** Who the deleted accounts were, by uid: names for what they made, after the accounts there are. */
export { readFormerUsers, repointFormerUsers } from '../lib/auth/former-users.ts';
/** The first number past every uid and gid an account or group has had, deleted ones too: `nextAccountId(vfs, access, usersPath, groupsPath)`. */
export { nextAccountId } from '../lib/auth/issued-ids.ts';
export { type DefaultOwnership, resolveDefaultOwnership } from '../lib/access/default-ownership.ts';
export { type AccessPreference, applyAccessPreference } from '../lib/access/access-preference.ts';

/* Settings, read as policy rather than from this shell's environment snapshot */
export { guestMayBrowse, readSettings, readSystemSettings, serviceKey, type SettingsContext } from '../lib/config/read-settings.ts';
export type { GroupId, Mode, UserId } from '../lib/mode/mod.ts';
/**
 * A hidden node's mode (`MODE_HIDDEN`, EIN-2119), seen only by an access that sees hidden things:
 * what is worked out for everyone, as a cover, a count or a span is, leaves such a node out.
 */
export { isHiddenMode } from '../lib/mode/level.ts';
export { MODE_HIDDEN } from '../lib/mode/constants.ts';
/** Give the softlinks to a hidden node, or into one, its access, so they name it to nobody else (EIN-2075). */
export { matchLinkAccess } from '../lib/access/hidden-links.ts';
/** An access that does not see hidden nodes (`hidden off`): what a screen, a link or work done for everyone reads as. */
export { withoutHidden } from '../lib/auth/hidden.ts';
/** The access a device or a screen is given things with, for whoever gives them: undefined for the administrator, as whom nothing is shown. */
export { screenAccess } from '../lib/auth/screen-access.ts';

/* VFS — the surface behind `cmd.sys.vfs` */
export type { ModuleVFS as NodeVFS } from '../vfs/node-vfs.ts';
export type { Node, NodeAttrs, NodeChild, NodeId, NodePath, NodeProps, NodeType } from '../vfs/node.ts';
export type {
  ChildrenOptions,
  CopyOptions,
  NodeAttrsUpdate,
  NodeChildEntry,
  NodeEntry,
  NodeEvent,
  NodeEventType,
  NodePropsUpdate,
  NodeReference,
  NodeResolveOptions,
} from '../vfs/types.ts';
export type {
  AggregateBucket,
  AttrCondition,
  AttrPathRef,
  AttrRef,
  FindLinksOptions,
  LinkEntry,
  NodeAggregateQuery,
  NodeQuery,
  NodeQueryCollation,
  NodeQueryCursor,
  NodeQueryEntry,
  NodeQueryOrder,
  NodeQueryRow,
  PositionCell,
  PositionGridQuery,
  ResolvedPath,
} from '../vfs/query.ts';
export { NodeAccessDeniedError, NodeAlreadyExistsError, NodeError, NodeNotFoundError } from '../vfs/errors.ts';
export type { ResourceHandleIf } from '../registries/types.ts';
/** A stream's writer, as `vfs.open` gives it to the one who opens a stream node to write. */
export { isStreamWriter, type StreamWriter } from '../registries/stream/types.ts';
/** A socket's listener, as `vfs.open` gives it to the socket's owner who opens it to read, and each end of its connections. */
export { isSocketConnection, isSocketListener, type SocketConnection, type SocketListener, type SocketPeer } from '../registries/socket/types.ts';

/* Shell helpers */
export { collectUnknownFlags, parseArgs, reportUnknownFlags } from '../lib/args/mod.ts';
/** The body of a command whose spec says `group: true`: `camera info <path>` runs `camera-info <path>`. */
export { dispatchSubcommand } from '../managers/exec/dispatch.ts';
export { shq } from '../lib/shell-quote/mod.ts';
export { type StepPhase, stepPhase } from '../lib/step-phase.ts';
export { STEP_EXIT_INPUT, STEP_EXIT_TEMPORARY } from '../lib/step-exit.ts';
/**
 * A service's command, one run at a time: `runAlone(cmd, name, (stop) => …)` waits for a run before it
 * that has been told to stop, as a restart may leave one, and refuses to run beside one that goes on.
 */
export { runAlone } from '../lib/services/run-alone.ts';
/** What a service's `checkCommand` and `gaugeCommand` answer (see `ServiceConfig`). */
export type { Gauge, HealthCheck } from '../lib/api/system.ts';

/* Domain events */
export { type DomainEvent, EVENTS_NODE_PATH, EVENTS_ROUTING_KEY, PIPELINE_EVENTS_NODE_PATH, PIPELINE_EVENTS_ROUTING_KEY } from '../lib/events/mod.ts';

/** How an event is matched against what waits for it, by its type, its folder and its values: a pipeline's trigger and an automation's alike. Browser code takes them from `@ein/api`. */
export { eventTypeMatches, pathIsUnder, textMatches, type TextMatchOptions, unmatchedField } from '../lib/api/event-match.ts';

/* Capture times: the one string a file's date is, and the instant it names */
export {
  type CaptureTimeParts,
  isCaptureTime,
  lowerBound,
  parseCaptureTime,
  type TimePrecision,
  toUtc,
  upperBoundExclusive,
  wallClockOf,
  withOffset,
} from '../lib/capture-time/mod.ts';
export { SYSTEM_TIME_ZONE, systemDay } from '../lib/datetime/mod.ts';

/* Media predicates that are core's to define (mimetype tables live in src/lib/media) */
export { isRawExtension, isRawMimetype, RAW_IMAGE_MIMETYPES, refineMimeByName } from '../lib/media/raw.ts';
export { isOriginalMedia } from '../lib/media/original.ts';
// The rendition table in /etc/renditions.yaml, for the commands that make renditions; its shape and
// the rules over it (which file a role is, which roles a picture gets) are `@ein/api`'s.
export { readRenditionTable, type RenditionTableRead } from '../lib/media/renditions.ts';

// The store condition for a file that is no other file's derivative.
export { NOT_DERIVED } from '../lib/kinds/mod.ts';

/* A node's cover picture, and distance on the map */
export { COVER_LINK_NAME, type CoverOwner, coverPaths, setCover, type SetCoverOptions } from '../lib/cover/mod.ts';
export { haversineMeters } from '../lib/geo/distance.ts';

/* Node comments, read by aggregate commands like media-details */
export { commentAccess, type CommentEntry, readComments } from '../lib/comments/mod.ts';
/** The access of a comment, or its folder, on a node that keeps what is said of it from visitors. */
export { keptAccess } from '../lib/comments/kept.ts';

/* What a `moved-<x>` command does: read the moves it is run with, and find the paths they took along */
export { followMoves, type PathMove, readPathMoves } from '../lib/path-moves/mod.ts';

/* What a `members-<type>` command answers `members` and `search --under` with */
export type { ContainerListing, ContainerMember } from '../lib/containers/types.ts';

/* What a `subject-<kind>` command answers `search --subject` with */
export type { SubjectEntry, SubjectListing, SubjectMatch, SubjectsOf } from '../lib/subjects/types.ts';

// Plane geometry over the position registry's shapes.
export { pointInPolygon } from '../registries/position/geo.ts';
export type { GeoBounds, PositionData, PositionFilter, PositionPoint, WithinMatch } from '../registries/position/types.ts';

// What the track registry knows about a track without reading its points (`NodeVFS.trackSummaries`).
export type { TrackSummary } from '../registries/track/types.ts';
// GPX documents read into fixes.
export { type Gpx, isGpx, parseGpx, timedPoints } from '../lib/track/gpx.ts';

// Devices: a module's drivers and the writes they make (`cmd.sys.devices`).
export type {
  AppendOptions,
  Driver,
  DriverAnswer,
  DriverInput,
  DriverWrite,
  LiveFormat,
  LiveOpen,
  LiveServed,
  ModuleDevices,
  ServedFile,
  ServedFiles,
} from '../managers/devices/types.ts';

// A series out of a log: the latest samples of a metrics series, core's own or one a module's
// service keeps, or any log's entries by time, as they are or summed up per interval.
export { readBuckets, readRange, readTail } from '../lib/metrics/read.ts';
export type { BucketSample, Sample } from '../lib/metrics/sample.ts';
export type { LogAggregate, LogBucketQuery } from '../registries/log/types.ts';
export { seriesPath } from '../lib/metrics/series.ts';
// The pool matched triggers wait in before they are instances: in core's `pools` series, the work
// not started yet, as against the work pools' work in line for a worker.
export { TRIGGER_POOL } from '../managers/pipeline/types.ts';

export type { UserAttrs } from '../vfs/types/user.ts';

// What a label marks, for a module that answers a narrower question than `search` does
// (archive's map). The command itself is `search`.
export { taggedPaths } from '../lib/search/sources.ts';

// What a module's view of the whole library leaves out, as `search` does: the trees under an
// unlisted directory, and which of a batch of nodes lie in one.
export { isUnlistedPath, UNLISTED_ATTR, unlistedIds, unlistedRoots } from '../lib/search/unlisted.ts';

// Which processing a folder wants, as the pipeline engine reads it for a trigger's `wants`: for a
// module's own tree, and for a pass that looks for missing work and must leave out what a folder
// does not want.
export { familiesOf, PROCESSING_ATTR, processingAt, type ProcessingRoot, processingRoots, wantsProcessing } from '../lib/processing.ts';

// The command catalogue: every command on the caller's PATH with its spec.
export { type CatalogueEntry, commandCatalogue, forgetCommandCatalogues } from '../lib/commands/catalogue.ts';

// A module's own texts searched by their words and by what they mean: cut, counted and ranked, embedded
// by the command `CFG_TEXT_EMBEDDER` names and kept as vectors, and the two rankings merged.
export {
  type CountedText,
  countText,
  cutText,
  EMBED_BATCH,
  embedTexts,
  MEANING_FLOOR,
  MEANING_STRICT,
  mergeRankings,
  plainText,
  rankByWords,
  type SimilarTexts,
  similarTexts,
  snippetOf,
  tellingWords,
  textEmbedder,
  textModel,
  type TextVector,
  textVectorType,
  writeTextVectors,
} from '../lib/text-search/mod.ts';

// Where a module may connect at an address a person gives: the public internet, and off it what the
// gate's `local` allows, checked again at each connection; and an answer read only up to a limit.
export { AddressGate, type AddressGateOptions, followRedirects, type GateFetch, inNetworks, isPublicAddress, readAtMost } from '../lib/net/address-gate.ts';

// The Web UI's navigation as the caller gets it: what a module reads to know the map styles and
// layers its caller is offered, and their settings.
export { readUiNav } from '../builtin/ui/lib/read-nav.ts';
export type { MapLayerEntry, MapLayerParams, MapStyleEntry, MapTiles, UiNav } from '../builtin/ui/lib/nav.ts';
