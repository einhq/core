import { Access } from '../../lib/access/types.ts';
import { ResourceHandleIf } from '../../registries/types.ts';
import { EchoMode } from '../shell/readline/mod.ts';
import { SystemCore } from '../../system-core.ts';
import { ExecutionManager } from './mod.ts';
import { Signal } from './signal.ts';
import type { Input } from './command-input.ts';
import { CmdOpts, type TtyAccessInput } from './types.ts';

export type CommandSystemCore = SystemCore & {
  cem: ExecutionManager;
};

export type { VfsCommand } from '../../lib/vfs-command.ts';

export interface Command {
  readonly sys: CommandSystemCore;

  readonly opts: CmdOpts;
  readonly env: Record<string, string>;
  /** The tty's `launchEnv`: where a setting no one at the shell may change is read. */
  readonly launchEnv: Readonly<Record<string, string>>;
  /** The tty's client address, when known: where a password typed into the command comes from. */
  readonly from?: string;
  readonly cwd: string;
  readonly id: string;
  readonly parentId?: string;
  readonly access: Access;
  readonly name: string;
  /**
   * Whether this command's stdout is the terminal, as isatty says: a stage writing into a pipe, or
   * output redirected to a file or captured by `$(…)`, is not.
   */
  readonly tty: boolean;
  /** Whether the shell has a terminal to read from, wherever this command's output goes. */
  readonly hasTerminal: boolean;
  readonly json: boolean;
  readonly args: string[];
  readonly stdinId: string;
  readonly stdout: ResourceHandleIf;
  readonly stderr: ResourceHandleIf;
  readonly interrupted: boolean;
  /** Aborted by a terminating signal, for cancelling what the command waits on. */
  readonly interruptSignal: AbortSignal;
  readonly signal: Signal | undefined;
  readonly detached: boolean;
  readonly forground: boolean;
  readonly rows: number;
  readonly cols: number;

  /** Stdin, read as bytes, lines or text; `openStdin` is the handle, for raw use. */
  readonly stdin: Input;
  openStdin(): Promise<ResourceHandleIf>;

  init(): Promise<void>;
  dispose(): Promise<void>;

  kill(signal: Signal): Promise<void>;
  onSignal(handler: ((signal: Signal) => void) | null): void;
  onInterrupt(handler: (() => void) | null): void;
  setDetached(detached: boolean): void;

  onResize(handler: ((rows: number, cols: number) => void) | null): void;
  resize(rows: number, cols: number): Promise<void>;

  setForground(forground: boolean): Promise<void>;

  /**
   * Ask on the terminal and read the answer. A command whose session has no terminal is not asked: it
   * fails at once with `<name>: no terminal to answer on; <instead>`, `instead` saying how to give
   * the answer without one (`add --force`).
   *
   * The answer is read from stdin and the question written to stdout; with `terminal`, both go to
   * the terminal itself, the question on stderr, as a process's `/dev/tty` does: for a command whose
   * stdin is the data it works through.
   */
  prompt(prompt?: string, echoMode?: EchoMode, instead?: string, opts?: { terminal?: boolean }): Promise<string>;
  /** Write text, or bytes as they are, to stdout. */
  write(data: string | Uint8Array): Promise<void>;
  writeLn(data: string): Promise<void>;
  writeJSON(data: any, pretty?: boolean): Promise<void>;
  writeYAML(data: any): Promise<void>;
  writeError(data: string): Promise<void>;
  clearScreen(): Promise<void>;

  /**
   * Say how much of its work the command has done, from 0 to 1. A pipeline step shows the last
   * value beside the step while it runs; elsewhere it goes nowhere. For work that takes minutes:
   * what the fraction counts is the command's own business.
   */
  progress(fraction: number): void;

  /**
   * Run a script and capture its output; past `timeoutMs` it is stopped, with `timedOut` set. With
   * `stdin`, the script reads that text as its stdin.
   */
  execute(script: string, opts?: { timeoutMs?: number; stdin?: string }): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
  /**
   * This command as it acts for the decision `decision`, a ULID the caller made (`Access.decision`):
   * its `access`, and what it runs with `execute` and `executeInline`, record that id with every
   * write. With `cause`, the id of an audit record, the writes also say what they were made because of.
   * A script run
   * with `executeInline` is then run in a subshell. The rest is this command itself.
   */
  forDecision(decision: string, cause?: string): Command;
  /**
   * Run a script in this command's context, its output the command's. Its stdin is the command's,
   * or with `terminalStdin` the terminal's input; without a terminal (no `hasTerminal`) that is refused.
   */
  executeInline(script: string, opts?: { terminalStdin?: boolean }): Promise<number>;
  /** Sign this shell in and, with `session`, its session, returning the token that hands the session's new secret to the browser. */
  login(username: string, password: string, session?: boolean): Promise<string | undefined>;
  /** Sign this shell out and, with `session`, its session, returning its handover token as `login` does. */
  logout(session?: boolean): Promise<string | undefined>;
  /**
   * Act as a share link from now on, in this shell and with `session` in its session, which then
   * lasts `expiresSec` after its last activity.
   */
  actAsLink(access: Access, session?: boolean, expiresSec?: number): Promise<void>;
  /** Add an event to the access log as this shell's: its account, session, client address and origin. */
  recordAccess(input: TtyAccessInput): Promise<void>;
  /** Make this shell's sign-in an administrator's, and with `session` its session's (`user-elevate`). */
  elevate(password: string, session?: boolean): Promise<string | undefined>;
  /** Make this shell's sign-in, and with `session` its session's, no longer an administrator's. */
  unelevate(session?: boolean): Promise<string | undefined>;
  /** Show hidden nodes in this shell's sign-in, and with `session` its session's (`hidden on`). */
  hiddenOn(password: string, session?: boolean): Promise<string | undefined>;
  /**
   * Hide hidden nodes again in this shell's sign-in, and with `session` its session's, killing the
   * other commands running there seeing them.
   */
  hiddenOff(session?: boolean): Promise<string | undefined>;
  /** Make this shell's sign-in, and with `session` its session's, show things as the group (`show-as --session`). */
  showAsSignIn(groupname: string, session?: boolean): Promise<string | undefined>;
  /** Make this shell's sign-in, and with `session` its session's, show everything again, with the account's password. */
  stopShowingAs(password: string, session?: boolean): Promise<string | undefined>;

  /**
   * Raw mode passes every input byte through unchanged, for editors and the like. Cooked mode,
   * the default, intercepts control characters such as Ctrl+C.
   */
  setRawMode(raw: boolean): void;
}
