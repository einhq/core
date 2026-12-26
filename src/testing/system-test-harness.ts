/**
 * System Test Harness
 *
 * Starts an EiN instance (HTTP + SSH) for end-to-end testing. Provides
 * SSH/SFTP client factories.
 */

import { basename, dirname, join } from '@std/path';
import { Client, generateKeyPair, type SFTP } from 'ssh2';
import { type Access, ADMIN_ACCESS, ADMIN_GID, ADMIN_UID, ADMIN_USERNAME } from '../lib/access/mod.ts';
import { setAccountPassword } from '../lib/auth/account-password.ts';
import { BufferManager, type BufferManagerIf } from '../managers/buffer/mod.ts';
import { ExecManager, type ExecutionManager } from '../managers/exec/mod.ts';
import { RouterManager } from '../managers/router/mod.ts';
import { ServiceManager } from '../managers/services/mod.ts';
import { ShellManager } from '../managers/shell/mod.ts';
import { Shell } from '../managers/shell/shell.ts';
import { setFirstAdminPassword } from '../init/admin-password.ts';
import { boot } from '../init/boot.ts';
import { isLinkedEtc } from '../managers/exec/commands/mod/module-links.ts';
import { buildPathExportLine } from '../managers/exec/commands/mod/path-line.ts';
import { contributionsOf, registerContributions, unregisterContributions } from '../lib/contributions/registry.ts';
import { ensureArchiveRoots } from '../lib/contributions/roots.ts';
import { DeviceManager } from '../managers/devices/mod.ts';
import type { SystemCore } from '../system-core.ts';
import { expandModuleDeps } from './module-deps.ts';
import { LIB_SOURCE_DIR, MODULES_DIR, moduleSourceDir } from '../modules/repo.ts';
import { startHttpServer } from '../servers/http/http-server.ts';
import { SSHServer } from '../servers/ssh/mod.ts';
import { LocalNodeVFS, type NodeVFS } from '../vfs/mod.ts';
import { NODE_TYPE_SESSION, type SessionAttrs } from '../vfs/types/session.ts';
import type { UserAttrs } from '../vfs/types/user.ts';
import {
  ARCHIVE_PATH,
  BIN_PATH,
  ETC_PATH,
  GROUPS_PATH,
  HOME_MODE,
  homePath,
  HOMES_PATH,
  LIB_PATH,
  LINKS_PATH,
  LOGS_PATH,
  MOD_PATH,
  pathEnv,
  SERVICES_PATH,
  SESSIONS_PATH,
  TAGS_ROOT,
  TEMP_PATH,
  USERS_PATH,
} from '../lib/paths.ts';
import { createMemoryTestVfs } from './memory-vfs.ts';
import { createPgTestVfs, type PgTestVfsOptions } from './pg-vfs.ts';
import { ShellClient } from './shell-client.ts';

const ADMIN_PASSWORD = 'admin';

/**
 * The environment a test instance's modules ask for: each module's own `test/environment.json`
 * (variable to value) for the modules a test loads and what they depend on, under every `CFG_*`
 * the test process was started with — how `make container-test` points an instance at real
 * services. A module uses it to keep a test away from a service nothing answers for in the fast
 * tier, say.
 *
 * It is handed to boot below, so `config publish` writes it into /etc/environment, which the
 * services and a pool worker source through /etc/bashrc.
 */
const testEnvironment = (modules: string[]): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of modules) {
    try {
      Object.assign(env, JSON.parse(Deno.readTextFileSync(join(MODULES_DIR, name, 'test', 'environment.json'))));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  for (const [key, value] of Object.entries(Deno.env.toObject())) if (key.startsWith('CFG_')) env[key] = value;
  return env;
};

/**
 * scrypt at its production cost is ~150 ms of CPU per hash, a login verifies by
 * hashing again, and the suite creates users and logs in constantly — on the
 * critical path of every file that boots, logs in, and tears down. The cost is written into the
 * hash, so this reaches every verify of a hash this instance made, whether by
 * `createUser` below or by `user-passwd` in the test boot, which reads it from the system shell's
 * launch environment. See
 * `src/lib/auth/password.ts`.
 */
const passwordEnv: Record<string, string> = {
  CFG_PASSWORD_HASH_LOGN: '10',
};

/**
 * Copy a mounted module's `etc/` files into /etc, each only when /etc has none of that name, and
 * link its drop-in directories as `/etc/<x>.d/<module>`, as `mod setup` does; its settings, which
 * setup links too, are left out.
 */
const copyEtcFiles = async (vfs: NodeVFS, name: string): Promise<void> => {
  const etc = join(moduleSourceDir(name), 'etc');
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(etc));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory && isLinkedEtc(entry.name) && entry.name !== 'config') {
      await vfs.ensure(ADMIN_ACCESS, 'directory', ETC_PATH, entry.name, { props: { mode: 0o755 } });
      if (await vfs.exists(ADMIN_ACCESS, join(ETC_PATH, entry.name, name), { follow: false })) continue;
      await vfs.create(ADMIN_ACCESS, 'softlink', join(ETC_PATH, entry.name), name, {
        props: { mode: 0o777, softlink: join(MOD_PATH, name, 'etc', entry.name) },
      });
      continue;
    }
    if (!entry.isFile || isLinkedEtc(entry.name) || await vfs.exists(ADMIN_ACCESS, join(ETC_PATH, entry.name))) continue;
    await vfs.create(ADMIN_ACCESS, 'file', ETC_PATH, entry.name, { props: { mode: 0o644 } });
    const handle = await vfs.open(ADMIN_ACCESS, join(ETC_PATH, entry.name), { mode: 'w' });
    try {
      await handle.write(await Deno.readFile(join(etc, entry.name)));
    } finally {
      await handle.close();
    }
  }
};

const baseEnv: Record<string, string> = {
  ...pathEnv(),
  ADMIN_USERNAME: 'admin',
  ADMIN_UID: '0',
  ADMIN_GID: '0',
  COOKIE_NAME: 'ein-test',
  ...passwordEnv,
};

export type SystemTestOptions = {
  httpPort?: number;
  sshPort?: number;
  ssh?: boolean;
  /** run the full boot sequence with ShellManager + ServiceManager */
  boot?: boolean;
  /** back the file registry with this disk directory instead of memory (needed when external tools must read node content) */
  fileRoot?: string;
  /** with `fileRoot`, keep the volatile tier in this directory instead of there */
  volatileRoot?: string;
  /** mount the data VFS at `/` under a router-only root, as EiN does */
  rootMount?: boolean;
  /** keep the nodes, the db file tier and the queues in PostgreSQL tables instead of memory (not with `fileRoot` or `rootMount`) */
  pg?: PgTestVfsOptions;
  /** extra repo modules (by name under modules/) to mount with their bin on PATH; in boot mode they get `mod setup` */
  modules?: string[];
  /**
   * Extra environment for the boot shell, and therefore for every service it
   * starts.
   *
   * This is how a test tunes the pipeline engine, which takes its limits from
   * `cmd.env`: per harness, unlike the process environment that the fast tier's
   * parallel files share.
   */
  env?: Record<string, string>;
  verbose?: boolean;
};

export type InstanceContext = {
  vfs: NodeVFS;
  cem: ExecutionManager;
  bufferManager: BufferManagerIf;
  /** The relay registries bind to: what a test publishes on reaches a bound log, queue or track. */
  routerManager: RouterManager;
  /** The devices under `/dev`: a test registers a driver here as a module's service does. */
  devices: DeviceManager;
  shell: Shell;
  httpPort: number;
  sshPort: number;
  baseUrl: string;
};

export type SSHExecResult = {
  stdout: string;
  stderr: string;
  code: number;
};

export class SystemTestHarness {
  private vfs?: LocalNodeVFS;
  private routerManager?: RouterManager;
  private devices?: DeviceManager;
  private bufferManager?: BufferManager;
  private shell?: Shell;
  private sshServer?: SSHServer;
  private httpAbortController?: AbortController;
  private httpServerPromise?: Promise<void>;
  private shellManager?: ShellManager;
  serviceManager?: ServiceManager;

  instance?: InstanceContext;

  /** Modules whose contributions `start` registered outside boot, dropped in `stop()`. */
  private contributionOwners: string[] = [];

  constructor(private options: SystemTestOptions = {}) {}

  async start(): Promise<InstanceContext> {
    // A test naming `media` gets `media` and everything media declares it needs, in dependency
    // order — otherwise `mod setup` refuses the install and the failure looks unrelated to the
    // test. Expanding here rather than making tests spell out transitive deps keeps `modules:`
    // meaning "what this test is about".
    const modules = expandModuleDeps(this.options.modules ?? []);
    // `baseEnv` already carries `$BIN_PATH:$CORE_BIN_PATH` from `pathEnv()`;
    // only the extra test modules' bin directories are appended, which is the
    // one thing a test instance has that a real one does not.
    const env = {
      ...baseEnv,
      ...testEnvironment(modules),
      PATH: [baseEnv.PATH, ...modules.map((m) => `${MOD_PATH}/${m}/bin`)].join(':'),
      ...this.options.env,
    };

    const routerManager = new RouterManager();
    await routerManager.init();
    this.routerManager = routerManager;

    const bufferManager = new BufferManager();
    await bufferManager.init();
    this.bufferManager = bufferManager;

    const vfs = this.options.pg ? await createPgTestVfs(routerManager, this.options.pg) : (await createMemoryTestVfs(routerManager, {
      fileRoot: this.options.fileRoot,
      volatileRoot: this.options.volatileRoot,
      rootMount: this.options.rootMount,
    })).vfs;
    this.vfs = vfs;

    const devices = new DeviceManager({ vfs, routerManager });
    vfs.setDeviceSink(devices);
    this.devices = devices;
    const sysCore: SystemCore = { vfs, bufferManager, routerManager, devices };
    const cem = new ExecManager(sysCore);
    await cem.init();
    sysCore.execManager = cem;

    let shell: Shell;

    // Booted or not, as in main.ts: the shells EiN opens for itself, such as `mod install`'s.
    const shellManager = new ShellManager({ cem, vfs, bufferManager });
    await shellManager.init();
    sysCore.shellManager = shellManager;
    this.shellManager = shellManager;

    if (this.options.boot) {
      // Full boot: managers + init scripts, like main.ts
      const serviceManager = new ServiceManager({
        vfs,
        cem,
        bufferManager,
        servicesPath: SERVICES_PATH,
        logsPath: LOGS_PATH,
      });
      await serviceManager.init();
      sysCore.serviceManager = serviceManager;
      this.serviceManager = serviceManager;

      // The boot shell is what `service start-all` hands to every service,
      // so this is the only route by which a test can configure one, a pool
      // worker included.
      const settings = { ...testEnvironment(modules), ...passwordEnv, ...this.options.env };
      // Launched with them, as main.ts launches it with the container's: `config publish`
      // publishes what the shell was launched with.
      shell = await shellManager.createSystemShell({ sessionPath: '!/.session-system', env: settings });
      this.shell = shell;

      // No file roots, so the root above stays and temporary files stay in memory; no ports or
      // browser shell of its own (HEADLESS), since the harness serves HTTP; the test's modules alone.
      await boot(shell, {
        EXTERNAL_DEV_MODULES_PATH: MODULES_DIR,
        EXTERNAL_DOCS_PATH: join(import.meta.dirname!, 'fixtures', 'guide'),
        DEV_MODULES: modules.join(' '),
        HEADLESS: '1',
        COOKIE_NAME: baseEnv.COOKIE_NAME,
        ...settings,
      });
      // The tests sign in as admin/admin.
      await setFirstAdminPassword(vfs, { ...passwordEnv, INITIAL_ADMIN_PASSWORD: 'admin' });
    } else {
      // The skeleton a non-booted instance needs, at the paths `pathEnv()` names.
      const ensurePath = async (path: string, mode = 0o755) => {
        let parent = '/';
        for (const segment of path.split('/').filter(Boolean)) {
          await vfs.ensure(ADMIN_ACCESS, 'directory', parent, segment, { props: { mode } });
          parent = parent === '/' ? `/${segment}` : `${parent}/${segment}`;
        }
      };

      for (const dir of [TEMP_PATH, SESSIONS_PATH, LINKS_PATH, HOMES_PATH, USERS_PATH, BIN_PATH, ETC_PATH, GROUPS_PATH, MOD_PATH]) {
        await ensurePath(dir);
      }
      // The archive and core's label tree, as 02_archive.sh makes them at boot; the other roots are
      // the modules' (below).
      await ensurePath(ARCHIVE_PATH, 0o1771);
      await ensureArchiveRoots(vfs, [TAGS_ROOT]);
      await vfs.update(ADMIN_ACCESS, TEMP_PATH, { props: { mode: 0o1777 } });

      shell = await this.createSystemShell(cem, vfs, bufferManager, env);
      this.shell = shell;

      await shell.runAndCapture(`mount ${BIN_PATH} command`);

      await ensurePath(LIB_PATH);
      await shell.runAndCapture(`mount ${LIB_PATH} filesystem "filesPath=${LIB_SOURCE_DIR},readonly"`);
      for (const name of modules) {
        await vfs.ensure(ADMIN_ACCESS, 'directory', MOD_PATH, name, { props: { mode: 0o755 } });
        await shell.runAndCapture(`mount ${MOD_PATH}/${name} filesystem "filesPath=${moduleSourceDir(name)},readonly"`);
        // Where `mod setup` puts it: a shell that sources /etc/bashrc takes the modules' bins off
        // the PATH it inherits, and has them back from there.
        await shell.runAndCapture(`echo '${buildPathExportLine(`${MOD_PATH}/${name}/bin`)}' >> ${ETC_PATH}/bashrc`);
      }

      // What `mod setup` would register in memory and a mounted module needs to work: its
      // completable node types and the archive roots it creates — without them a non-boot
      // instance would differ from a real one in exactly the location most command tests operate.
      // Dropped again in `stop()`.
      for (const name of modules) {
        let manifest: Parameters<typeof contributionsOf>[0];
        try {
          manifest = JSON.parse(await Deno.readTextFile(join(moduleSourceDir(name), 'mod.json')));
        } catch (error) {
          // A test may still name a module since removed; mounting it above did nothing either.
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
        const contributions = contributionsOf(manifest);
        if (registerContributions(name, contributions)) await ensureArchiveRoots(vfs, contributions.roots ?? []);
        this.contributionOwners.push(name);
        // The files of its `etc/` that `mod setup` copies into /etc when none is there, such as
        // the rendition table: what the module's commands read from /etc.
        await copyEtcFiles(vfs, name);
      }
      // A module's `/etc/bashrc` has the servers' shells take their settings from the files, so
      // the test's are written there, as 10_config.sh writes the container's.
      if (modules.length > 0) {
        const { code, stderr } = await shell.runAndCapture('config publish');
        if (code !== 0) throw new Error(`config publish failed: ${stderr}`);
      }

      await this.createUser(vfs, 'admin', ADMIN_PASSWORD, ADMIN_UID, ADMIN_GID);
    }

    let sshPort = 0;
    if (this.options.ssh !== false) {
      const kp = await generateKeyPair('ed25519');
      const sshServer = new SSHServer({
        port: this.options.sshPort ?? 0,
        hostKey: kp.private,
        cem,
        vfs,
        bufferManager,
        env,
      });
      sshPort = await sshServer.start();
      this.sshServer = sshServer;
    }

    const ac = new AbortController();
    this.httpAbortController = ac;
    const listening = Promise.withResolvers<number>();
    this.httpServerPromise = startHttpServer({
      port: this.options.httpPort ?? 0,
      signal: ac.signal,
      cem,
      vfs,
      bufferManager,
      devices,
      rootPath: '/',
      env,
      onListen: (info) => listening.resolve(info.port),
    }).catch((err) => {
      listening.reject(err);
      throw err;
    });
    const httpPort = await listening.promise;

    routerManager.release();

    this.instance = {
      vfs,
      cem,
      bufferManager,
      routerManager,
      devices,
      shell,
      httpPort,
      sshPort,
      baseUrl: `http://localhost:${httpPort}`,
    };

    return this.instance;
  }

  /** Create an HTTP session node and return the Cookie header for it (admin access by default) */
  async createHttpSession(access?: Access): Promise<{ cookie: string; sessionPath: string }> {
    if (!this.instance) throw new Error('instance not started');

    const name = crypto.randomUUID().replaceAll('-', '');
    const secret = crypto.randomUUID().replaceAll('-', '');
    const sessionPath = `${SESSIONS_PATH}/session-${name}`;

    await this.instance.vfs.create<SessionAttrs>(ADMIN_ACCESS, NODE_TYPE_SESSION, SESSIONS_PATH, `session-${name}`, {
      props: { mode: 0o700 },
      attrs: {
        secret,
        access: access ?? { uid: ADMIN_UID, gid: ADMIN_GID, gids: [ADMIN_GID] },
        env: {},
        createdAt: Date.now(),
        lastActivity: Date.now(),
        expiresSec: 60 * 60,
      },
    });

    return { cookie: `${baseEnv.COOKIE_NAME}=${name}.${secret}`, sessionPath };
  }

  /** Connect a ShellClient to the instance's HTTP API shell, logged in as admin by default */
  async createShellClient(opts?: { username?: string; password?: string; login?: boolean }): Promise<ShellClient> {
    if (!this.instance) throw new Error('instance not started');

    const client = await ShellClient.connect(this.instance.baseUrl);

    if (opts?.login !== false) {
      const username = opts?.username ?? ADMIN_USERNAME;
      const password = opts?.password ?? ADMIN_PASSWORD;
      const result = await client.exec(`login ${username} ${password}`);
      if (!result.success) {
        client.close();
        throw new Error(`login failed for ${username}: ${result.error}`);
      }
    }

    return client;
  }

  /** Open a shell of the admin's whose stdin never ends, as nothing writes it and nothing closes it. The caller closes the shell. */
  async openShell(env: Record<string, string> = {}): Promise<Shell> {
    const { cem, vfs, bufferManager } = this.instance ?? {};
    if (!cem || !vfs || !bufferManager) throw new Error('instance not started');

    const { sessionPath } = await this.createHttpSession();
    const shell = new Shell({ cem, vfs, bufferManager, sessionPath, env });
    await shell.open();
    return shell;
  }

  /** Connect an SSH client to the instance's SSH server */
  async connectSSH(opts?: { username?: string; password?: string }): Promise<Client> {
    if (!this.instance) throw new Error('instance not started');
    if (!this.sshServer) throw new Error('ssh server not started (ssh: false)');

    const client = new Client();

    const ready = new Promise<void>((resolve, reject) => {
      client.on('ready', () => resolve());
      client.on('error', (err: Error) => reject(err));
    });

    // A refused sign-in rejects both; the first one's rejection is the caller's
    await Promise.all([
      client.connect({
        host: 'localhost',
        port: this.instance.sshPort,
        username: opts?.username ?? 'admin',
        password: opts?.password ?? ADMIN_PASSWORD,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
      }),
      ready,
    ]);
    return client;
  }

  /** Connect an SFTP client to the instance's SSH server */
  async connectSFTP(opts?: { username?: string; password?: string }): Promise<{ client: Client; sftp: SFTP }> {
    const client = await this.connectSSH(opts);
    const sftp = await client.sftp();
    return { client, sftp };
  }

  /** Run a command over SSH, without a terminal, and collect output; `stdin` is sent and then ended. */
  async runSSH(command: string, opts?: { username?: string; password?: string; stdin?: Uint8Array }): Promise<SSHExecResult> {
    const client = await this.connectSSH(opts);

    try {
      const channel = await client.exec(command);
      if (opts?.stdin) {
        const writer = channel.writable.getWriter();
        await writer.write(opts.stdin);
        await writer.close();
      }
      const decoder = new TextDecoder();
      const stderrDecoder = new TextDecoder();
      let stdout = '';
      let stderr = '';

      const stdoutDone = channel.readable.pipeTo(
        new WritableStream<Uint8Array>({
          write(chunk) {
            stdout += decoder.decode(chunk, { stream: true });
          },
        }),
      ).catch(() => {});

      const stderrStream = channel.stderr as ReadableStream<Uint8Array>;
      const stderrDone = stderrStream.pipeTo(
        new WritableStream<Uint8Array>({
          write(chunk) {
            stderr += stderrDecoder.decode(chunk, { stream: true });
          },
        }),
      ).catch(() => {});

      const code = await new Promise<number>((resolve) => {
        let exitCode = 0;
        channel.on('exit-status', (c: number) => {
          exitCode = c;
        });
        channel.on('close', () => {
          resolve(exitCode);
        });
      });

      await Promise.all([stdoutDone, stderrDone]);

      return { stdout, stderr, code };
    } finally {
      client.end();
    }
  }

  async stop(): Promise<void> {
    for (const owner of this.contributionOwners.splice(0)) unregisterContributions(owner);

    if (this.serviceManager) {
      try {
        await this.serviceManager.stopAll();
      } catch { /* ignore */ }
      try {
        await this.serviceManager.dispose();
      } catch { /* ignore */ }
    }

    if (this.shellManager) {
      try {
        await this.shellManager.dispose();
      } catch { /* ignore */ }
    }

    if (this.sshServer) {
      await this.sshServer.stop();
    }

    if (this.httpAbortController) {
      this.httpAbortController.abort();
      try {
        await this.httpServerPromise;
      } catch { /* expected abort error */ }
    }

    if (this.shell) {
      try {
        await this.shell.close();
      } catch { /* ignore */ }
    }
    this.devices?.dispose();
    if (this.vfs) {
      try {
        await this.vfs.dispose();
      } catch { /* ignore */ }
    }
    if (this.routerManager) {
      try {
        await this.routerManager.dispose();
      } catch { /* ignore */ }
    }
    if (this.bufferManager) {
      try {
        await this.bufferManager.dispose();
      } catch { /* ignore */ }
    }
  }

  private async createSystemShell(
    cem: ExecutionManager,
    vfs: NodeVFS,
    bufferManager: BufferManagerIf,
    env: Record<string, string>,
  ): Promise<Shell> {
    const sessionPath = '!/.session-system';

    await vfs.ensure<SessionAttrs>(
      ADMIN_ACCESS,
      NODE_TYPE_SESSION,
      dirname(sessionPath),
      basename(sessionPath),
      {
        props: { mode: 0o700 },
        attrs: {
          secret: crypto.randomUUID().replaceAll('-', ''),
          access: {
            uid: ADMIN_UID,
            gid: ADMIN_GID,
            gids: [ADMIN_GID],
          },
          createdAt: Date.now(),
          lastActivity: Date.now(),
          env: {
            ...env,
            USER: ADMIN_USERNAME,
            HOME: homePath(ADMIN_USERNAME),
          },
        },
      },
    );

    const shell = new Shell({
      cem,
      vfs,
      bufferManager,
      sessionPath,
      env: {
        ...env,
        USER: ADMIN_USERNAME,
        HOME: homePath(ADMIN_USERNAME),
      },
    });
    await shell.open();

    if (this.options.verbose) {
      const decoder = new TextDecoder();
      const stdout = await shell.openIOHandle('stdout', 'r');
      stdout.readable.pipeTo(
        new WritableStream<Uint8Array>({
          write(line) {
            console.log('[stdout]', decoder.decode(line).trimEnd());
          },
        }),
      ).catch(() => {});

      const stderr = await shell.openIOHandle('stderr', 'r');
      stderr.readable.pipeTo(
        new WritableStream<Uint8Array>({
          write(line) {
            console.error('[stderr]', decoder.decode(line).trimEnd());
          },
        }),
      ).catch(() => {});
    }

    return shell;
  }

  private async createUser(vfs: NodeVFS, username: string, password: string, uid: number, gid: number): Promise<void> {
    // The account the administrator's, as `user-create` makes it, and the home the user's.
    const accountPath = join(USERS_PATH, username);
    await vfs.create<UserAttrs>(ADMIN_ACCESS, 'user', USERS_PATH, username, {
      props: { mode: 0o755 },
      attrs: { name: username, uid, gid },
    });
    await vfs.ensure(ADMIN_ACCESS, 'directory', HOMES_PATH, username, { props: { mode: HOME_MODE, uid, gid } });

    await setAccountPassword(vfs, ADMIN_ACCESS, accountPath, password, baseEnv);
  }
}

/**
 * Create a system test harness with convenient setup/teardown
 */
export function createSystemTestContext(options?: SystemTestOptions) {
  const harness = new SystemTestHarness(options);

  return {
    harness,

    async setup(): Promise<{ instance: InstanceContext }> {
      const instance = await harness.start();
      return { instance };
    },

    async teardown(): Promise<void> {
      await harness.stop();
    },
  };
}
