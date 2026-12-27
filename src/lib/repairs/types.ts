/**
 * What mends data an earlier release stored wrong: a command EiN runs once by itself after an update
 * (the `repairs` service). In a module's `mod.json`, or core's own (`CORE_REPAIRS`).
 */
export type RepairDecl = {
  /**
   * Its name among its owner's: lower case, digits and `-`. What an installation has done is kept by
   * it, so a repair that has to run again everywhere gets another.
   */
  id: string;
  /** What it mends, in a sentence. */
  description: string;
  /**
   * The command, as it is typed to write (`comments-repair --apply`). It can be stopped and run again.
   * It exits 0 when it is done, `STEP_EXIT_TEMPORARY` when what it needs is away, such as the media
   * service, and is then tried every hour, and anything else when it failed.
   */
  command: string;
  /** Repairs that go first, as `<owner>/<id>`: those not declared here are not waited for. */
  after?: string[];
  /**
   * How many days after it was done, or failed for good, it runs again, for one that cannot reach everything at once, such
   * as what is in a trash and may be restored. Once is enough for one without.
   */
  everyDays?: number;
  /**
   * For a repair a person has to decide on: a command that only looks, and the number in its JSON
   * answer that says how much there is to mend. More than none is told to the administrator, and
   * `command` runs only when they say so.
   */
  asks?: { command: string; count: string };
};

/** What an installation keeps of a repair it has come to. */
export type RepairRecord = {
  /** `waiting` is tried again at `next`, and so is one `done` or `failed` that has an `everyDays`. */
  state: 'done' | 'waiting' | 'asks' | 'failed' | 'skipped';
  /** When it came to this, in epoch ms. */
  at: number;
  /** When it is looked at again, in epoch ms. */
  next?: number;
  /** How many times in a row it has failed. */
  failures?: number;
  /** How much there is to mend, for one that asks. */
  count?: number;
  /** The last line it said. */
  said?: string;
};
