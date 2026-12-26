import { basename, dirname, join } from '@std/path';
import { toText } from '@std/streams/to-text';
import { IdLockManager } from '../../lib/async/mod.ts';
import { withoutSettings } from '../../lib/config/mod.ts';
import { isOutage, runAsBackground, throughOutage } from '../../lib/pg/mod.ts';
import type { ExecutionManager } from '../exec/mod.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { awayFolder } from '../../modules/away.ts';
import { moduleSetupOf } from '../../modules/setup-state.ts';
import { createLogger } from '../logger/mod.ts';
import type { BufferManagerIf } from '../buffer/mod.ts';
import type { ResourceHandleIf } from '../../registries/types.ts';
import { Shell } from '../shell/shell.ts';
import { ensureSystemSession } from '../shell/system-session.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';
import { type LogAttrs, NODE_TYPE_LOG } from '../../vfs/types/log.ts';
import type { ManagerIf } from '../types.ts';
import { moduleOfService, serviceLink } from './owner.ts';
import type { ServiceConfig, ServiceInfo, ServiceInstance, ServiceStatus } from './types.ts';

const logger = createLogger('service-registry');

const DEFAULT_STOP_TIMEOUT = 5000;
const DEFAULT_RESTART_WINDOW = 60000;
const DEFAULT_MAX_RESTARTS = 3;
const FIRST_RESTART_DELAY = 1000;
const RESTART_DELAY_GROWTH = 5;
/** Far longer than `mod install` takes between renaming a module's old folder away and the new one in. */
const MODULE_SWAP_MS = 1000;

/** Waits `ms`, or until `signal` aborts. */
const waitUnlessAborted = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

const encodeLogLine = (line: string): string => JSON.stringify(line.endsWith('\r') ? line.slice(0, -1) : line);

export type ServiceManagerConfig = {
  vfs: NodeVFS;
  cem: ExecutionManager;
  bufferManager: BufferManagerIf;
  servicesPath: string;
  logsPath: string;
};

export class ServiceManager implements ManagerIf {
  private services: Map<string, ServiceInstance> = new Map();
  // Lifecycle ops are serialized per service, so an overlapping start/stop/restart
  // waits instead of racing on the instance map and shell.
  private readonly locks = new IdLockManager();
  private readonly vfs: NodeVFS;
  private readonly cem: ExecutionManager;
  private readonly bufferManager: BufferManagerIf;
  private readonly servicesPath: string;
  private readonly logsPath: string;

  constructor(config: ServiceManagerConfig) {
    this.vfs = config.vfs;
    this.cem = config.cem;
    this.bufferManager = config.bufferManager;
    this.servicesPath = config.servicesPath;
    this.logsPath = config.logsPath;
  }

  async init(): Promise<void> {}

  async dispose(): Promise<void> {
    await this.stopAll();
  }

  async start(name: string, env: Record<string, string>): Promise<void> {
    await this.locks.withLocks([name], () => this.startOnRequest(name, env));
  }

  async stop(name: string): Promise<void> {
    await this.locks.withLocks([name], () => this.stopLocked(name));
  }

  /** Stop a service that waits to be restarted, also when that restart has just begun. Any other is left as it is. */
  async callOffRestart(name: string): Promise<void> {
    if (!this.services.get(name)?.restarting) return;
    await this.locks.withLocks([name], async () => {
      const instance = this.services.get(name);
      if (instance?.restarting || instance?.status === 'running') await this.stopLocked(name);
    });
  }

  async restart(name: string, env: Record<string, string>): Promise<void> {
    await this.locks.withLocks([name], async () => {
      // Stop is best-effort: an instance that has already exited makes stopLocked
      // throw "is not running", and a restart still starts a fresh one.
      // One that waits to be restarted has nothing to stop, and keeps its wait should this start throw.
      if (this.services.has(name) && !this.services.get(name)?.restarting) {
        try {
          await this.stopLocked(name);
        } catch (err) {
          logger.warn(`restart: stop phase for '${name}' failed, starting anyway`, {
            error: (err as Error).message,
          });
        }
      }
      await this.startOnRequest(name, env);
    });
  }

  /** Start a service someone asked for. One that waits to be restarted goes on waiting when this start throws. */
  private async startOnRequest(name: string, env: Record<string, string>): Promise<void> {
    const current = this.services.get(name);
    try {
      await this.startLocked(name, env);
    } catch (err) {
      if (current?.restarting) this.services.set(name, current);
      logger.error(`Failed to start service '${name}':`, err);
      throw err;
    }
  }

  private getAvailablePath(name: string): string {
    return join(this.servicesPath, 'available', name);
  }

  private getEnabledPath(name: string): string {
    return join(this.servicesPath, 'enabled', name);
  }

  /** Asks for the link itself: the service of a module whose folder is away is enabled still. */
  private isEnabled(name: string): Promise<boolean> {
    return this.vfs.exists(ADMIN_ACCESS, this.getEnabledPath(name), { follow: false });
  }

  private async loadConfig(name: string): Promise<ServiceConfig> {
    const configPath = join(this.getAvailablePath(name), 'config.json');
    const config: ServiceConfig = { name };

    try {
      const handle = await this.vfs.open(ADMIN_ACCESS, configPath, { mode: 'r' });
      const content = await toText(handle.readable);
      await handle.close();
      const parsed = JSON.parse(content);
      return { ...config, ...parsed };
    } catch (err) {
      // A service started without its config would run without its restart policy
      if (isOutage(err)) throw err;
      return config;
    }
  }

  /** What the service `name` lacks to be started, or undefined when its files are there. */
  private async missingFiles(name: string): Promise<string | undefined> {
    const servicePath = this.getAvailablePath(name);
    if (!await this.vfs.exists(ADMIN_ACCESS, servicePath)) {
      const registered = await this.vfs.exists(ADMIN_ACCESS, servicePath, { follow: false });
      return registered ? `the folder of service '${name}' is missing: ${servicePath} leads nowhere` : `service '${name}' does not exist`;
    }
    if (!await this.vfs.exists(ADMIN_ACCESS, join(servicePath, 'start.sh'))) return `service '${name}' has no start.sh script`;
    return undefined;
  }

  /** The installed module that ships the service `name`, when that module's folder is away. */
  private async awayModule(name: string): Promise<string | undefined> {
    const module = moduleOfService(await serviceLink(this.vfs, this.servicesPath, name));
    return module !== undefined && await awayFolder(this.vfs, module) !== undefined ? module : undefined;
  }

  private async startLocked(
    name: string,
    env: Record<string, string>,
    restartState?: Pick<ServiceInstance, 'restartCount' | 'restartTimes'>,
  ): Promise<void> {
    if (this.services.has(name)) {
      const instance = this.services.get(name)!;
      if (instance.status === 'running' || instance.status === 'starting') {
        throw new Error(`service '${name}' is already running`);
      }
    }

    const servicePath = this.getAvailablePath(name);
    const startScript = join(servicePath, 'start.sh');

    const instance: ServiceInstance = {
      name,
      status: 'starting',
      shell: null as unknown as Shell,
      hangup: new AbortController(),
      exited: Promise.withResolvers<void>(),
      startedAt: Date.now(),
      restartCount: restartState?.restartCount ?? 0,
      restartTimes: restartState?.restartTimes ?? [],
      config: { name },
    };

    let kept = true;
    try {
      let missing = await this.missingFiles(name);
      if (missing) {
        const module = await this.awayModule(name);
        // `health` lists a module whose setup failed, which says it for all of its services
        const told = module !== undefined && moduleSetupOf(module)?.ok === false;
        kept = !told && await this.vfs.exists(ADMIN_ACCESS, servicePath, { follow: false });
        if (kept) {
          // An update takes a module's folder away for a moment
          if (module !== undefined) await new Promise((resolve) => setTimeout(resolve, MODULE_SWAP_MS));
          missing = await this.missingFiles(name);
        }
        if (missing) throw new Error(missing);
      }

      instance.config = await this.loadConfig(name);
    } catch (err) {
      // Shows as failed and not as stopped, so that `health` lists it, unless nobody registered it or its module
      // is listed instead. With the database away, the service may well exist.
      if (kept || isOutage(err)) {
        instance.status = 'failed';
        this.services.set(name, instance);
      }
      throw err;
    }
    const { config } = instance;
    this.services.set(name, instance);

    try {
      // The session lives under servicesPath, since the service's own directory may be read-only.
      const sessionsBase = join(this.servicesPath, 'sessions');
      await this.vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, this.servicesPath, 'sessions');
      await this.vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, sessionsBase, name);
      const sessionPath = join(sessionsBase, name, 'session');
      await ensureSystemSession(this.vfs, sessionPath);

      const shell = new Shell({
        cem: this.cem,
        vfs: this.vfs,
        bufferManager: this.bufferManager,
        sessionPath,
        origin: 'service',
        env: {
          SERVICE_NAME: name,
          SERVICE_PATH: servicePath,
          SERVICES_PATH: this.servicesPath,
          ...withoutSettings(env),
          ...config.env,
        },
      });
      await shell.open();
      instance.shell = shell;

      await this.setupLogCapture(name, shell);

      instance.status = 'running';
      logger.info(`Service '${name}' started`);

      this.runServiceScript(instance, startScript);
    } catch (err) {
      // Kept as a failed instance, so that a start that throws shows as failed and not as stopped
      instance.status = 'failed';
      instance.restarting = restartState !== undefined;
      await instance.shell?.close().catch(() => {});
      throw err;
    }
  }

  /**
   * Run `start.sh` in the background and handle its exit.
   *
   * The script runs under the instance's own abort signal, and `stopLocked`
   * aborts it alongside the SIGTERM. SIGTERM reaches only the commands running
   * at that moment, background jobs included; the abort is checked between
   * commands and ends a `wait`, so a `while true; do ...; sleep 3600; done`
   * service ends at the interrupted step instead of starting its next pass.
   *
   * A `background` service runs its whole script — and therefore the daemon it
   * starts, and every command that daemon invokes — inside the background
   * postgres work class. Setting it at the root covers every query the service
   * makes, wherever in the call tree it is issued.
   */
  private async runServiceScript(instance: ServiceInstance, startScript: string): Promise<void> {
    const { name, config, shell, hangup } = instance;
    const run = () => shell.run(`source "${startScript}"`, undefined, { signal: hangup.signal });

    try {
      const exitCode = await (config.workClass === 'background' ? runAsBackground(run) : run());
      await this.handleServiceExit(name, shell, exitCode);
    } catch (err) {
      logger.error(`Service '${name}' script error:`, err);
      await this.handleServiceExit(name, shell, 1);
    }
  }

  private async handleServiceExit(name: string, shell: Shell, exitCode: number): Promise<void> {
    const instance = this.services.get(name);
    // A manual restart can install a new instance before the old run promise
    // settles. Its exit belongs to the old shell and must not change or restart
    // the replacement.
    if (!instance || instance.shell !== shell) return;

    instance.lastExitCode = exitCode;
    logger.info(`Service '${name}' exited with code ${exitCode}`);

    // stopLocked keeps the instance in the map while it waits for this
    // transition. An interrupted command commonly reports a non-zero code;
    // that is an intentional stop, not an on-failure restart.
    if (instance.status === 'stopping') {
      // The jobs the script left behind got the SIGTERM too, and put their work away before the shell goes
      await this.cem.waitForTty(shell.name, instance.config.stopTimeout ?? DEFAULT_STOP_TIMEOUT, { skipDetached: true });
      // The grace ran out meanwhile, and stopLocked closed the shell by force
      if (instance.status !== 'stopping') return;

      instance.status = 'stopped';
      instance.exited.resolve();
      try {
        await instance.shell.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    const policy = instance.config.restartPolicy || 'never';
    const wanted = policy === 'always' || (policy === 'on-failure' && exitCode !== 0);

    if (wanted && this.mayRestart(instance)) {
      const env = instance.shell.getEnv();
      try {
        await instance.shell.close();
      } catch {
        // Ignore close errors
      }
      await this.restartAfterFailure(instance, env);
    } else {
      instance.status = exitCode === 0 ? 'stopped' : 'failed';
      try {
        await instance.shell.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  /**
   * Start the service of an instance that has ended again, after a delay that grows with each restart
   * in the window. A start that throws is an attempt like one whose script fails, and is followed by
   * the next until the restart limit is reached. A stop, or a start someone asks for, ends the wait.
   * A service that is not enabled when the wait is over stays failed.
   */
  private async restartAfterFailure(instance: ServiceInstance, env: Record<string, string>): Promise<void> {
    const { name } = instance;
    // Nothing runs during the delay. Marking that accurately lets an explicit
    // start or restart replace the instance without waiting on a dead shell.
    instance.status = 'failed';
    instance.restarting = true;

    let settled = false;
    while (!settled) {
      const delay = this.restartDelay(instance);
      instance.restartCount++;
      instance.restartTimes.push(Date.now());
      logger.info(`Restarting service '${name}' in ${Math.round(delay / 1000)} s (attempt ${instance.restartCount})`);

      await waitUnlessAborted(delay, instance.hangup.signal);

      settled = await this.locks.withLocks([name], async () => {
        // Stopped or started by someone during the delay: the requested operation wins.
        if (this.services.get(name) !== instance) return true;

        try {
          if (!await this.isEnabled(name)) {
            instance.restarting = false;
            logger.info(`Service '${name}' is disabled and is not restarted`);
            return true;
          }
          await this.startLocked(name, env, {
            restartCount: instance.restartCount,
            restartTimes: instance.restartTimes,
          });
          return true;
        } catch (err) {
          logger.error(`Failed to restart service '${name}':`, err);
          // The ended instance is kept rather than the one that never ran: its config is the one that was read whole.
          this.services.set(name, instance);
          instance.lastExitCode = undefined;
          instance.restarting = this.mayRestart(instance);
          return !instance.restarting;
        }
      });
    }
  }

  private recentRestarts(instance: ServiceInstance): number {
    const restartWindow = instance.config.restartWindow ?? DEFAULT_RESTART_WINDOW;
    const now = Date.now();
    return instance.restartTimes.filter((t) => now - t < restartWindow).length;
  }

  private mayRestart(instance: ServiceInstance): boolean {
    const maxRestarts = instance.config.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    if (this.recentRestarts(instance) < maxRestarts) return true;

    logger.warn(`Service '${instance.name}' exceeded max restarts (${maxRestarts}) within window`);
    return false;
  }

  /**
   * How long to wait before the next restart: 1, 5 and 15 seconds with the default limits. A delay longer
   * than the first is at most three quarters of the restart's share of the window, so that a service
   * that keeps failing soon reaches the limit before its first restart leaves the window.
   */
  private restartDelay(instance: ServiceInstance): number {
    const maxRestarts = instance.config.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    const restartWindow = instance.config.restartWindow ?? DEFAULT_RESTART_WINDOW;
    const longest = Math.max(FIRST_RESTART_DELAY, 0.75 * restartWindow / maxRestarts);
    return Math.min(FIRST_RESTART_DELAY * RESTART_DELAY_GROWTH ** this.recentRestarts(instance), longest);
  }

  private async setupLogCapture(name: string, shell: Shell): Promise<void> {
    // Service definitions are configuration under /etc; their mutable output
    // belongs with the other machine-owned logs under /var/logs.
    const logsBase = join(this.logsPath, 'services');
    await this.vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, this.logsPath, 'services');
    const logsPath = this.getLogsPath(name);

    await this.vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, logsBase, name);

    // Each start truncates the pair of log nodes, so they hold this run's output.
    const stdoutPath = join(logsPath, 'stdout.log');
    const stderrPath = join(logsPath, 'stderr.log');

    await this.ensureLogNode(stdoutPath);
    await this.ensureLogNode(stderrPath);

    this.pipeHandleToLog(await shell.openIOHandle('stdout', 'r'), stdoutPath).catch((err) => logger.error(`Failed to pipe stdout for service '${name}':`, err));
    this.pipeHandleToLog(await shell.openIOHandle('stderr', 'r'), stderrPath).catch((err) => logger.error(`Failed to pipe stderr for service '${name}':`, err));
  }

  private async ensureLogNode(path: string): Promise<void> {
    if (await this.vfs.exists(ADMIN_ACCESS, path)) {
      const node = await this.vfs.get(ADMIN_ACCESS, path);
      if (node.type !== NODE_TYPE_LOG) {
        throw new Error(`service log path '${path}' has unsupported node type '${node.type}'`);
      }

      const handle = await this.vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
      await handle.close();
      return;
    }

    const name = basename(path);
    const attrs: LogAttrs = { retention: 'forever' };
    await this.vfs.create(ADMIN_ACCESS, NODE_TYPE_LOG, dirname(path), name, { attrs });
  }

  private async pipeHandleToLog(sourceHandle: ResourceHandleIf, logPath: string): Promise<void> {
    const logHandle = await this.vfs.open(ADMIN_ACCESS, logPath, { mode: 'a' });
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let pending = '';

    // A LogHandle accepts newline-delimited JSON, while service output is an
    // arbitrary byte stream whose chunks need not end on either a line or a
    // UTF-8 boundary. Frame it into JSON-string entries before appending.
    const entries = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) controller.enqueue(encoder.encode(`${encodeLogLine(line)}\n`));
      },
      flush: (controller) => {
        pending += decoder.decode();
        if (pending.length > 0) {
          controller.enqueue(encoder.encode(`${encodeLogLine(pending)}\n`));
        }
      },
    });

    // Each chunk is one line, so what is written again after an outage is that line alone.
    const log = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        await throughOutage(() => logHandle.write(chunk));
      },
    });

    try {
      await sourceHandle.readable.pipeThrough(entries).pipeTo(log);
    } finally {
      await sourceHandle.close();
      await logHandle.close();
    }
  }

  private async stopLocked(name: string): Promise<void> {
    const instance = this.services.get(name);
    if (!instance) {
      throw new Error(`service '${name}' is not running`);
    }

    if (instance.restarting) {
      this.services.delete(name);
      instance.hangup.abort(new Error('service stopping'));
      logger.info(`Service '${name}' stopped while it waited to be restarted`);
      return;
    }

    if (instance.status === 'stopping') {
      throw new Error(`service '${name}' is already stopping`);
    }

    if (instance.status !== 'running' && instance.status !== 'starting') {
      throw new Error(`service '${name}' is not running`);
    }

    instance.status = 'stopping';
    const stopTimeout = instance.config.stopTimeout ?? DEFAULT_STOP_TIMEOUT;

    logger.info(`Stopping service '${name}'...`);

    // Abort first, so the script does not step past the command SIGTERM
    // interrupts — see `runServiceScript`.
    instance.hangup.abort(new Error('service stopping'));
    try {
      await this.cem.signal(instance.shell.name, 'SIGTERM', { includeBackground: true, skipDetached: true });
    } catch {
      // Signalling might fail if the shell is already closed
    }

    // Wait for the script and its jobs to end, up to the grace; `handleServiceExit` resolves `exited`.
    let grace: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        instance.exited.promise,
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, stopTimeout);
        }),
      ]);
    } finally {
      clearTimeout(grace);
    }

    if (instance.status === 'stopping') {
      logger.warn(`Force stopping service '${name}' after timeout`);
      try {
        await instance.shell.close();
      } catch {
        // Ignore close errors
      }
      instance.status = 'stopped';
    }

    this.services.delete(name);
    logger.info(`Service '${name}' stopped`);
  }

  /** Drop what is known of a service that has ended, once it is no longer registered. */
  forget(name: string): void {
    const instance = this.services.get(name);
    if (instance && !instance.restarting && (instance.status === 'failed' || instance.status === 'stopped')) this.services.delete(name);
  }

  get(name: string): ServiceInstance | undefined {
    return this.services.get(name);
  }

  getLogsPath(name: string): string {
    return join(this.logsPath, 'services', name);
  }

  getStatus(name: string): ServiceStatus {
    const instance = this.services.get(name);
    return instance?.status || 'stopped';
  }

  async getInfo(name: string): Promise<ServiceInfo> {
    const instance = this.services.get(name);
    const config = await this.loadConfig(name);
    const enabled = await this.isEnabled(name);

    return {
      name,
      status: instance?.status || 'stopped',
      enabled,
      description: config.description,
      startedAt: instance?.startedAt,
      restartCount: instance?.restartCount,
      lastExitCode: instance?.lastExitCode,
      restarting: instance?.restarting,
      statusCommand: config.statusCommand,
      checkCommand: config.checkCommand,
      gaugeCommand: config.gaugeCommand,
    };
  }

  async listAvailable(): Promise<string[]> {
    const availablePath = join(this.servicesPath, 'available');
    try {
      const children = await this.vfs.children(ADMIN_ACCESS, availablePath);
      return children.map((c) => c.name);
    } catch {
      return [];
    }
  }

  async listEnabled(): Promise<string[]> {
    const enabledPath = join(this.servicesPath, 'enabled');
    try {
      const children = await this.vfs.children(ADMIN_ACCESS, enabledPath);
      return children.map((c) => c.name);
    } catch {
      return [];
    }
  }

  async list(): Promise<ServiceInfo[]> {
    const available = await this.listAvailable();
    const infos: ServiceInfo[] = [];

    for (const name of available) {
      infos.push(await this.getInfo(name));
    }

    return infos;
  }

  async startAll(env: Record<string, string>): Promise<void> {
    const enabled = await this.listEnabled();
    for (const name of enabled) {
      try {
        if (!this.services.has(name) || this.services.get(name)?.status !== 'running') {
          await this.start(name, env);
        }
      } catch {
        // Logged by the start; the others are started all the same
      }
    }
  }

  async stopAll(): Promise<void> {
    const running = [...this.services.keys()];
    // Every service is stopped at once. One after another, a slow service's
    // stop timeout delays the rest, and the container manager may kill the
    // process before the pool workers release their claimed steps and leases.
    // Lifecycle locks are per service, so independent stops can run together.
    await Promise.all(running.map(async (name) => {
      try {
        await this.stop(name);
      } catch (err) {
        logger.error(`Failed to stop service '${name}':`, err);
      }
    }));
  }
}
