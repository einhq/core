export type MetricPoint = { at: number; value: number };

/** `host-metrics`: the machine's CPU and memory, this container's share of each, and the event loop's lag now, each with its recent history. */
export type HostMetrics = {
  /** The machine's CPU (`percent`, `series`), and `ownPercent` the share of it that is EiN's own container. */
  cpu?: { percent?: number; ownPercent?: number; cores: number; load1?: number; series: MetricPoint[] };
  /**
   * This container's memory against its cap (`usedBytes`, `limitBytes`, `percent`, `series`), and
   * `machine`, the whole machine's in use (total less available) and its total, with its own series.
   */
  memory?: {
    usedBytes: number;
    limitBytes?: number;
    percent?: number;
    series: MetricPoint[];
    machine?: { usedBytes: number; totalBytes: number; percent: number; series: MetricPoint[] };
  };
  /** How late a ready callback ran in the last sampling interval; the series is the p99. */
  lag?: { p99Ms: number; maxMs: number; series: MetricPoint[] };
  /** False until the sampler has written anything — the UI says "warming up". */
  sampled: boolean;
  /** The device of the machine EiN runs on (`/dev/<device>`), whose readings the machine's figures are. */
  device: string;
};

export type StorageTier = {
  tier: string;
  path: string;
  device: string;
  totalBytes: number;
  freeBytes: number;
  usedPercent?: number;
  /**
   * The bytes of the files in this tier, by their `size` attrs as the last node census found them;
   * the rest of the filesystem's used bytes are anything else on it. Absent before the first census.
   */
  filesBytes?: number;
  /**
   * How much more of the tier's disk is used per day, over the last seven days or since the disk
   * was changed. Negative means the tier is draining. Undefined until there is a day to measure over.
   */
  bytesPerDay?: number;
  daysUntilFull?: number;
};

/** One of the database's largest tables, with its indexes and TOAST. */
export type DatabaseTable = { name: string; bytes: number };

/** `df`: free space per storage tier and how fast it is going, and the database's size and its largest tables, largest first. */
export type DiskUsage = { tiers: StorageTier[]; databaseBytes?: number; databaseTables?: DatabaseTable[] };

/** `system-info`: which instance this is, and what it runs. */
export type SystemInfo = {
  hostname: string;
  /** Core's own version. */
  version: string;
  /** The module API core provides, which every module's `coreApi` range is checked against. */
  api: string;
  /**
   * The commit the running tree is, and its date (ISO 8601), and each module's commit by name: a
   * checkout's (`-dirty` when it had uncommitted changes), or the one `mod install` fetched.
   * Absent when nothing says.
   */
  build?: { commit: string; date: string; modules?: Record<string, string> };
  /** The commit of einhq.eu's site the bundled documentation is from. Absent when nothing says. */
  docs?: string;
  /** PostgreSQL's server version. Absent without a database, or when it does not answer. */
  database?: string;
  denoVersion: string;
  uptimeMs: number;
  /** The IANA time zone the archive is shown and counted in (`TZ` of the deployment), such as `Europe/Stockholm`. */
  timeZone: string;
};

/**
 * Where a shell's input comes from: an SSH login, a command run over SSH, the UI's terminal
 * panel, the Web UI's own connection, a service, or the instance itself.
 */
export type ShellOrigin = 'ssh' | 'ssh-exec' | 'terminal' | 'web' | 'service' | 'system';

/** One row of `ps`: a command running now. */
export type ProcessEntry = {
  /** What `kill` takes. */
  pid: string;
  name: string;
  args: string[];
  /** What it runs, where name and arguments do not say: a background job's source text. */
  label?: string;
  uid: number;
  user: string;
  /** The shell it runs in (its `$TTY_NAME`). */
  tty: string;
  origin: ShellOrigin;
  /** The service whose shell it runs in. */
  service?: string;
  startedAt: number;
  /** False for a job started with `&`. */
  foreground: boolean;
  cwd: string;
};

/** One row of `who`: an open session — an SSH login, a terminal panel or a Web UI connection. */
export type SessionEntry = {
  tty: string;
  origin: Extract<ShellOrigin, 'ssh' | 'terminal' | 'web'>;
  /** The client's address. */
  from?: string;
  uid: number;
  user: string;
  /** When the shell opened. */
  since: number;
  /** The last input or command. */
  activeAt: number;
  cwd: string;
  /** The command in the foreground now, with its arguments. */
  command?: string;
};

/** One row of `service-list`. */
export type ServiceEntry = {
  name: string;
  status: string;
  /** Set on a `failed` one that EiN waits to start again by itself. */
  restarting?: boolean;
  enabled: boolean;
  description: string;
  restartCount: number;
  /**
   * Who ships it: `core`, or the module whose `services/` it is registered from. Absent for one an
   * administrator added with `service add` from anywhere else.
   */
  module?: string;
  /** When the running instance started, epoch ms. Absent when not running. */
  startedAt?: number;
  /**
   * One line the service says about itself, from its own `statusCommand` (`service-list --detail`).
   *
   * `running` is the only thing the manager can report, and for some services that is the
   * uninteresting half: the model server can be up and captioning on the CPU at a fifth of
   * its rate, which is invisible from here and looks exactly like a slow crawl. The service
   * declares the command; core never learns what it means.
   */
  detail?: string;
};

/** A service's state in one word: its status, or `restarting` while it has failed and waits to be started again. */
export const serviceState = ({ status, restarting }: Pick<ServiceEntry, 'status' | 'restarting'>): string => restarting ? 'restarting' : status;

/** One check of `health`: a name, whether it is fine, and why. */
export type HealthCheck = {
  name: string;
  /** `fail` means a person has something to do; `warn` something worth knowing that sorts itself out. */
  state: 'ok' | 'warn' | 'fail';
  reason: string;
  /** Where the documentation tells more, as the shell's route: `/docs/archive/places#where-the-maps-and-addresses-come-from`. */
  docs?: string;
  /** The service that answered it (its `checkCommand`); absent for core's own. */
  service?: string;
};

/** `repairs list`: what mends data an earlier release stored wrong, and how it went on this installation. */
export type RepairEntry = {
  /** `<core or the module>/<id>`. */
  name: string;
  description: string;
  command: string;
  /** `asks` is the administrator's to decide on; `failed` has been tried as often as it is by itself. */
  state: 'waiting' | 'running' | 'done' | 'asks' | 'failed' | 'skipped';
  /** When it came to that state, or was last tried, in epoch ms; absent before the first time. */
  at?: number;
  /** How much there is to mend, for one that asks. */
  count?: number;
  /** The last line it said. */
  said?: string;
};

/**
 * `health`: is the system fine and keeping up, in one word, and the checks that word comes from.
 *
 * - `healthy` — nothing is waiting that could run.
 * - `catching-up` — work is waiting, and some of it finished in the last hour.
 * - `stuck` — work is waiting, and none of it finished in the last hour.
 * - `needs-person` — a check failed: something will not sort itself out.
 */
export type HealthAnswer = {
  verdict: 'healthy' | 'catching-up' | 'stuck' | 'needs-person';
  /** The verdict in a sentence, with the number that decided it. */
  summary: string;
  checks: HealthCheck[];
};

/** A meter a service draws beside the host's (its `gaugeCommand`): ems's card memory, say. */
export type Gauge = {
  label: string;
  /** 0–100, for the bar; absent for a gauge that is only a value. */
  percent?: number;
  value: string;
  /** The service that answered it. */
  service?: string;
};

/** One entry of `dmesg`. */
export type LogLine = { timestamp: string; level: string; name: string; message: string; extra: string };

/** One job kind of a pool: its counts now and how fast it moves. */
export type PoolKindThroughput = {
  kind: string;
  ready: number;
  claimed: number;
  done: number;
  failed: number;
  perHour?: number;
  inPerHour?: number;
  etaMs?: number;
  /**
   * Set when this kind has ready jobs and no live worker offers it, and has for longer than
   * the grace period — the backlog will never drain, and `etaMs` is meaningless for it. Not
   * the same as a worker being on another kind right now, which is waiting that ends.
   */
  unservableSince?: number;
  /** When the oldest of its ready jobs was added: how long the back of its line has waited. */
  oldestReadyAt?: number;
  /**
   * Set while every worker that offers the kind rests it after steps of it could not run (exit
   * 75): when it is tried again. Nothing failed; the kind waits for EMS.
   */
  restingUntil?: number;
  /** With `restingUntil`: the workers resting it, by name (`models`, `models@laptop`). */
  restingIn?: string[];
  /**
   * The newest step of the kind that could not run yet (exit 75), while none of it has completed
   * since: when, and why, as its service said — what a resting kind, or one whose jobs are handed
   * back one at a time, is waiting on.
   */
  refusal?: PoolKindRefusal;
  /** With `refusal`: whether it was EMS that turned the step away, rather than another service. */
  refusedByEms?: boolean;
};

/**
 * A step that could not run yet: when (epoch ms), since when steps of the kind have been turned
 * away with none of it completing, and the last line of its error.
 */
export type PoolKindRefusal = { at: number; since: number; reason: string };

/** A pool's counts now and how fast it moves, from the sampler's series. */
export type PoolThroughput = {
  name: string;
  /** The pool node, for a `pool` command the page names — the alert on an unservable kind. */
  path: string;
  /**
   * `intake` is the engine's own staging pool — matched triggers waiting to
   * become instances, claimed by the engine rather than by a worker. Listing
   * it beside the pools jobs actually run out of reads as a second work
   * queue, which it is not; it is one stage of getting work made.
   */
  role: 'intake' | 'work';
  ready: number;
  claimed: number;
  done: number;
  failed: number;
  /** Jobs finishing per hour — what leaves. */
  perHour?: number;
  /**
   * Jobs arriving per hour — what enters.
   *
   * Derived from `ready + claimed + done + failed`, which is every job ever added and so a
   * counter in its own right; `rate` reads a fall in it as a reset, which is what a
   * cancellation or a purge looks like. Worth having next to the outflow: a backlog with a
   * finishing rate but no arrival rate is draining, and the same backlog with both is only
   * keeping up — the two look identical from the depth alone.
   */
  inPerHour?: number;
  /** Longest per-kind estimate — kinds drain in parallel, not in sequence. */
  etaMs?: number;
  /** Per job kind, since one pool mixes work of very different cost. */
  kinds?: PoolKindThroughput[];
};

/**
 * `pool-stat`: one pool's live counts and policy, with its throughput and the workers on it.
 * Without a path, every pool's, as an array.
 */
export type PoolStatAnswer = PoolThroughput & {
  workers: PoolWorkerInfo[];
  /** Claimable backlog (`ready` jobs). */
  backlog: number;
  counts: Record<'ready' | 'claimed' | 'done' | 'failed' | 'cancelled' | 'total', number>;
  policy: {
    agingSeconds: number;
    agingBoost: number;
    agingMax: number;
    leaseMs: number;
    maxAttempts: number;
    backoffMs: number;
    backoffMaxMs: number;
    sweepIntervalMs: number;
  };
};

/** `pool-wake`: the kinds whose rests it ended, and the pool each was resting on. */
export type PoolWakeAnswer = { ok: true; woken: { pool: string; kind: string }[] };

/**
 * A live pool worker and the kind it is on right now (`pool-stat`, per pool).
 *
 * The pool stores nothing about workers, so this is the only place the answer exists. Two
 * questions need it: why a kind with ready jobs is not draining (its worker is on another
 * one), and whether a kind has any worker at all. The second is answered as
 * `kinds[].unservableSince`, joined by the tracker `metrics-sampler` feeds.
 */
export type PoolWorkerInfo = {
  /** The service it runs as (`models`, `media-worker`), when it has a name. */
  name?: string;
  kinds: string[];
  currentKind?: string;
  kindSince?: number;
  kindQuantumMs: number;
  /** How many jobs it runs at once at most. */
  concurrency: number;
  /** What it offers the pool (`models: 4`, `cpu: 2`), and how much of that its claimed jobs hold now. */
  capacity: Record<string, number>;
  inUse: Record<string, number>;
  /** Its claimed jobs now, by kind. */
  running: Record<string, number>;
  reserveKinds: string[];
  reserveCapacity: Record<string, number>;
  nextReserveKind?: string;
  /** Reserved kind the worker is holding free capacity for; a full-looking pool admitting nothing has this set. */
  accumulatingFor?: string;
  /** Kinds resting after a step could not run: until when. */
  resting: Record<string, { until: number }>;
  /** The last step of each kind that could not run yet, while none of the kind has completed since. */
  refused: Record<string, PoolKindRefusal>;
};

export type NodeTypeGrowth = {
  type: string;
  total: number;
  totalBytes: number;
  years: { year: string; count: number; total: number; bytes: number; totalBytes: number }[];
  months: { month: string; count: number; total: number; bytes: number; totalBytes: number }[];
};

export type StatsOverview = {
  nodeTypes: NodeTypeGrowth[];
};
