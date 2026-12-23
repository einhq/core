/**
 * The supervisor's answers, as `supervisor status` passes them on: the services beside EiN, which
 * the supervisor installs, updates and removes when EiN asks (`CFG_SUPERVISOR_URL`).
 */

/** What the installed modules ask of a service: the newest line any asks for, and each one's range. */
export type ServiceWanted = {
  /** The image line that range is held to: `0.4` for `^0.4.4`, `1` for `^1.2.0`. */
  line: string;
  modules: { module: string; range: string }[];
};

/** What an update of a service would install that it does not run. */
export type ServiceAvailable = {
  /** The newer release, for a service with releases; none for the other image of the language model or the address lookup server. */
  version?: string;
  /** The image: `ghcr.io/einhq/ems:0.4.9`. */
  image: string;
};

/** The region whose map a service holds, for one that is installed with a region: the address lookup server. */
export type ServiceRegion = {
  /** One as it is written: `europe/sweden`. */
  example: string;
  /** The page that names every region. */
  source: string;
  /** What installing it with a region costs in time and memory. */
  note: string;
  /** The region it has, or had when it was last installed. */
  name?: string;
  /** Whether installing it again with another region gives it that one's map; a supervisor that refuses it says nothing. */
  changeable?: boolean;
};

/** What removing a service means for the machine. */
export type ServiceRemoval = {
  /** What stays there, as a sentence goes on: `its image of about 30 GB`. */
  keeps: string;
};

/** One service beside EiN. */
export type SupervisedService = {
  /** Its name in the installation: core, db, ems, llm, devices, nominatim, supervisor, or one a module names. */
  name: string;
  /** What it is, as a sentence names it: `the media service`. */
  title: string;
  /** Installed on request (the media service, the language model, the devices sidecar, the address lookup server), not always. */
  optional: boolean;
  installed: boolean;
  /** What it is given beyond an ordinary container, which installing it says first. */
  gives: string[];
  /** What installing it fetches. */
  size?: string;
  /** The region it is installed with, for a service that needs one. */
  region?: ServiceRegion;
  /** What removing it leaves on the machine, for an installed one the supervisor can remove. */
  removal?: ServiceRemoval;
  /** What it is busy with while it runs but does not answer yet, as the import of its map. */
  note?: string;
  /** The line of its image it runs at, which a supervisor from before releases says. */
  line?: string;
  wanted?: ServiceWanted;
  /** Its container's state (`running`, `exited`…), when it has one. */
  state?: string;
  /** Its health check's verdict (`healthy`, `starting`, `unhealthy`), when it has one. */
  health?: string;
  /** When its container started. */
  since?: string;
  /** The image its container runs. */
  image?: string;
  /** The release that image is (its `eu.einhq.version` label). */
  version?: string;
  /** When that image was built. */
  built?: string;
  /** What an update would install, when there is something newer: as with modules, nothing to update without it. */
  available?: ServiceAvailable;
  /** A service a module names that the supervisor does not know, and so cannot install. */
  unknown?: boolean;
};

/** An install, update or removal the supervisor runs, or the last one it ran. */
export type SupervisorJob = {
  id: string;
  /** The options of the setup.sh it runs: `--ems`, `--no-ems`, `--nominatim europe/sweden`, `--only core,db`. */
  args: string[];
  /** Who asked: a user's name, or the supervisor itself for a nightly or a module's update. */
  by: string;
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  /** The last lines of its output. */
  lines: string[];
};

/** What only setup.sh run on the machine itself can do, as writing the files that start EiN at boot. */
export type RunByHand = {
  /** The command to run there: `/home/anna/ein/setup.sh`. */
  command: string;
  /** Why, in whole sentences. */
  why: string;
};

/** `supervisor status`. */
export type SupervisorStatus = {
  /** Whether this installation has a supervisor: without one, setup.sh installs and updates the services. */
  configured: boolean;
  /** Why the supervisor did not answer. */
  error?: string;
  version?: string;
  /** The container engine, `podman` or `docker`. */
  engine?: string;
  /** When every service with something to install is updated each night, `HH:MM` in the machine's time; null for never. */
  updateAt?: string | null;
  /** When the supervisor last read which releases GitHub's registry has; null before its first reading. */
  checkedAt?: string | null;
  /** Why that reading failed for some service. */
  checkError?: string | null;
  services: SupervisedService[];
  job: SupervisorJob | null;
  /** A run of setup.sh this installation needs by hand; none, or null, when it needs none. */
  byHand?: RunByHand | null;
};
