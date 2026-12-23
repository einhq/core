/**
 * Clone the modules a module depends on into `modules/`, beside it, for its own check on a push
 * (its `.github/workflows/test.yml`): its files import theirs, so it neither type-checks nor runs
 * its tests without them. Each comes at its `main`, and so do the modules it depends on in turn.
 * Only the module's own tests run; how the modules work together is not this check's to test.
 *
 * On a session's branch, `wt/<slug>` (`GITHUB_REF_NAME`), core and each of those modules are taken at
 * their own branch of that name where they have one, so a change made in several repositories is
 * checked whole before any of it reaches a `main`.
 *
 * A module `<name>` is the repository `module-<name>` beside core, on the forge the check runs on:
 * `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY_OWNER`, which Forgejo's runner sets as GitHub's does.
 * `TOKEN` reads them, where the forge wants a sign-in to.
 *
 * Usage: deno run -A scripts/module-deps.ts <module-dir>
 */

import { join, resolve } from '@std/path';
import { MODULES_DIR } from '../src/modules/repo.ts';

const CORE_DIR = resolve(import.meta.dirname!, '..');

if (!Deno.args[0]) {
  console.error('usage: module-deps.ts <module-dir>');
  Deno.exit(2);
}

const server = new URL(Deno.env.get('GITHUB_SERVER_URL') ?? 'https://github.com');
const owner = Deno.env.get('GITHUB_REPOSITORY_OWNER') ?? 'einhq';
const token = Deno.env.get('TOKEN');
if (token) {
  server.username = 'x-access-token';
  server.password = token;
}

const dependencies = async (dir: string): Promise<string[]> => {
  const manifest = JSON.parse(await Deno.readTextFile(join(dir, 'mod.json')));
  return Object.keys(manifest.dependencies ?? {});
};

const exists = async (path: string) => {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
};

const git = async (...args: string[]) => (await new Deno.Command('git', { args, stdout: 'inherit', stderr: 'inherit' }).output()).code;
const repository = (name: string) => new URL(`${owner}/${name}.git`, server).href;

const ref = Deno.env.get('GITHUB_REF_NAME') ?? '';
const session = ref.startsWith('wt/') ? ref : undefined;

/** The session's branch when the repository at `url` has it. */
const sessionBranch = async (url: string): Promise<string | undefined> => {
  if (!session) return undefined;
  // 2 says the repository answered and has no such branch.
  const args = ['ls-remote', '--exit-code', '--heads', url, `refs/heads/${session}`];
  const { code } = await new Deno.Command('git', { args, stdout: 'null', stderr: 'inherit' }).output();
  if (code !== 0 && code !== 2) {
    console.error(`could not read the branches of ${new URL(url).pathname}`);
    Deno.exit(code);
  }
  return code === 0 ? session : undefined;
};

const core = repository('core');
const coreBranch = await sessionBranch(core);
if (coreBranch) {
  // Forced: the steps before this one had Deno write to core's deno.lock.
  const code = await git('-C', CORE_DIR, 'fetch', '--quiet', '--depth', '1', core, `refs/heads/${coreBranch}`) ||
    await git('-C', CORE_DIR, 'checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD');
  if (code !== 0) {
    console.error(`could not take core at ${coreBranch}`);
    Deno.exit(code);
  }
  console.log(`core at ${coreBranch}`);
}

const pending = await dependencies(resolve(Deno.args[0]));
while (pending.length > 0) {
  const name = pending.shift()!;
  const dir = join(MODULES_DIR, name);
  if (await exists(dir)) continue;
  const url = repository(`module-${name}`);
  const branch = await sessionBranch(url);
  const code = await git('clone', '--quiet', '--depth', '1', ...(branch ? ['--branch', branch] : []), url, dir);
  if (code !== 0) {
    console.error(`could not clone module-${name}`);
    Deno.exit(code);
  }
  console.log(`cloned module-${name}${branch ? ` at ${branch}` : ''}`);
  pending.push(...await dependencies(dir));
}
