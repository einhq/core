/**
 * Reach: who can get to a node along some path, as a formula over the grants of the directories
 * on the way. A store keeps each node's reach (ein/core#674), so a lookup by id or by index
 * checks one value instead of walking the path back up:
 *
 * ```
 * reach(root) = everyone
 * reach(n)    = OR over parents p of n:  reach(p) AND passes(p)
 * visible(n)  = admin OR (reach(n) admits the caller AND n grants it r)
 * ```
 *
 * `passes(p)` is who `p` lets through — execute, as `verifyAccess` grants it — written as
 * grantees rather than resolved, so group membership and a share link's expiry are judged against
 * the caller when it reads, and changing either rewrites nothing. A hidden `p` (`MODE_HIDDEN`)
 * adds a second set to the term, `h`, which only an access that sees hidden things passes.
 *
 * An administrator passes every grantee but `h`. A `p` nobody passes makes `reach(n)` nobody, `[]`,
 * which an administrator gets to all the same; once a hidden node lies on the way, it is the
 * administrator alone instead (`!`), with the `h` kept, so an administrator who does not see hidden
 * things is kept out too.
 */

import { isLinkUid } from './constants.ts';
import type { Access } from './types.ts';
import { isAdmin, linkLive, showAsParts } from './verify-access.ts';
import { isHiddenMode, type Ownership } from '../mode/mod.ts';

/**
 * One who may pass a node: `*` anyone, `u:N` the user N, `g:N` a member of group N, `a:N` the
 * share link N while it is live, `h` an access that sees hidden nodes, `!` an administrator.
 */
type Grantee = string;

/** Who passes one node: any one of them does. Sorted, without repeats; `['*']` is anyone. */
type Grantees = Grantee[];

/** One way down: a caller passing every set of grantees on it. An empty term is anyone. */
type ReachTerm = Grantees[];

/**
 * Who can get to a node: anyone some term admits. Normalized by `normalizeReach`, so two formulas
 * admit the same callers when, as written, they are equal; `[]` is nobody, `[[]]` everyone.
 */
export type ReachFormula = ReachTerm[];

export const REACH_EVERYONE: ReachFormula = [[]];
export const REACH_NOBODY: ReachFormula = [];

const ANYONE = '*';
const SEES_HIDDEN = 'h';
const ADMIN_ONLY = '!';

/**
 * Who `ownership` lets through, as `verifyAccess(access, ownership, 'x')` decides it for anyone
 * but an administrator: the owner, the group or anyone by the mode bits, and the access list's
 * entries granting execute. An access-list entry naming an account is the same grant as owning,
 * and is written as one; only a share link's depends on the link being live.
 */
export const passes = (ownership: Ownership): Grantees => {
  if (ownership.mode & 0o001) return [ANYONE];
  const grantees = new Set<Grantee>();
  if (ownership.mode & 0o100) grantees.add(`u:${ownership.uid}`);
  if (ownership.mode & 0o010) grantees.add(`g:${ownership.gid}`);
  for (const entry of ownership.acl ?? []) {
    if (!(entry.mode & 0o001)) continue;
    if (entry.uid !== undefined) grantees.add(isLinkUid(entry.uid) ? `a:${entry.uid}` : `u:${entry.uid}`);
    if (entry.gid !== undefined) grantees.add(`g:${entry.gid}`);
  }
  return [...grantees].sort();
};

const isSubset = (a: Grantees, b: Grantees): boolean => a.length <= b.length && a.every((grantee) => b.includes(grantee));

/** Whether `term` admits nobody but those `other` admits: each set of `other` holds one of `term`'s. */
const implies = (term: ReachTerm, other: ReachTerm): boolean => other.every((set) => term.some((own) => isSubset(own, set)));

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A term with what adds nothing left out: a set holding anyone, a repeat, and a set that holds
 * another of the term's whole (whoever passes the smaller passes it). Undefined when the term
 * admits nobody: it has an empty set.
 */
const normalizeTerm = (term: ReachTerm): ReachTerm | undefined => {
  const sets = new Map<string, Grantees>();
  for (const set of term) {
    if (set.length === 0) return undefined;
    if (set.includes(ANYONE)) continue;
    const sorted = [...new Set(set)].sort();
    sets.set(JSON.stringify(sorted), sorted);
  }
  const all = [...sets.values()];
  const kept = all.filter((set) => !all.some((other) => other !== set && isSubset(other, set)));
  return kept.sort((a, b) => compareKeys(JSON.stringify(a), JSON.stringify(b)));
};

/**
 * `formula` in its one written form: each term normalized, a term admitting nobody dropped, and a
 * term dropped when another admits everyone it does; the rest sorted.
 */
export const normalizeReach = (formula: ReachFormula): ReachFormula => {
  const terms = new Map<string, ReachTerm>();
  for (const term of formula) {
    const normal = normalizeTerm(term);
    if (normal) terms.set(JSON.stringify(normal), normal);
  }
  const all = [...terms.values()];
  const kept = all.filter((term) => !all.some((other) => other !== term && implies(term, other)));
  return kept.sort((a, b) => compareKeys(JSON.stringify(a), JSON.stringify(b)));
};

/** The text a normalized formula is stored and looked up by. */
export const reachKey = (formula: ReachFormula): string => JSON.stringify(formula);

/** Whether some way down `term` describes takes seeing hidden things. */
const termHidden = (term: ReachTerm): boolean => term.some((set) => set.length === 1 && set[0] === SEES_HIDDEN);

/**
 * Who gets to a child through a parent that `reach` gets to and that lets `through` pass; one that
 * is `hidden` lets only those who see hidden things pass as well. Nobody, `[]`, but an
 * administrator gets through a parent that lets nobody pass, unless seeing hidden things is on the
 * way: then the administrator alone, as long as it sees them.
 */
export const reachThrough = (reach: ReachFormula, through: Grantees, hidden = false): ReachFormula => {
  if (through.length === 0 && !hidden && !reach.some(termHidden)) return REACH_NOBODY;
  const pass = through.length === 0 ? [[ADMIN_ONLY]] : through.includes(ANYONE) ? [] : [through];
  const sets = [...pass, ...(hidden ? [[SEES_HIDDEN]] : [])];
  if (sets.length === 0) return reach;
  // A parent nobody but an administrator reaches is the administrator's alone below it.
  const from = reach.length === 0 ? [[[ADMIN_ONLY]]] : reach;
  return normalizeReach(from.map((term) => [...term, ...sets]));
};

/** Whether `ownership` hides what is under it (`MODE_HIDDEN`), as `reachThrough` takes it. */
export const hidesBelow = (ownership: Ownership): boolean => isHiddenMode(ownership.mode);

/** Who gets to a node by any of its ways down. */
export const reachAny = (formulas: ReachFormula[]): ReachFormula => normalizeReach(formulas.flat());

/**
 * Whether `access` is one of `grantee`, judged now. An administrator is every grantee but `h`, which
 * is whoever sees hidden things, and only an administrator is `!`. What an access acting through a share link is granted — as the
 * link, or as the account it shows things as — counts only while the link is live (`linkLive`).
 */
const admits = (grantee: Grantee, access: Access, live: boolean, admin: boolean): boolean => {
  if (grantee === ANYONE) return true;
  if (grantee === SEES_HIDDEN) return access.seesHidden === true;
  if (admin) return true;
  if (grantee === ADMIN_ONLY) return false;
  if (!live) return false;
  const id = Number(grantee.slice(2));
  switch (grantee[0]) {
    case 'u':
      return access.uid === id;
    case 'g':
      return access.gids.includes(id);
    case 'a':
      return access.uid === id || access.link?.uid === id;
    default:
      return false;
  }
};

/**
 * Whether `access` gets to a node of reach `formula`. An administrator gets everywhere no hidden node
 * (`MODE_HIDDEN`) closes to it, nobody's reach (`[]`) included. An access showing things as a group
 * gets there only where both its parts do (`showAsParts`).
 */
export const reachAdmits = (formula: ReachFormula, access: Access, now = Date.now()): boolean => {
  const parts = showAsParts(access);
  if (parts) return reachAdmits(formula, parts.own, now) && reachAdmits(formula, parts.group, now);
  const live = access.link === undefined || linkLive(access, now);
  const admin = isAdmin(access);
  if (admin && formula.length === 0) return true;
  return formula.some((term) => term.every((set) => set.some((grantee) => admits(grantee, access, live, admin))));
};

/** The ids `formula` names: users' (as owner, in an access list, or a share link's) and groups'. */
export const reachNamed = (formula: ReachFormula): { uids: number[]; gids: number[] } => {
  const uids = new Set<number>();
  const gids = new Set<number>();
  for (const grantee of formula.flat(2)) {
    if (grantee === ANYONE || grantee === SEES_HIDDEN || grantee === ADMIN_ONLY) continue;
    (grantee[0] === 'g' ? gids : uids).add(Number(grantee.slice(2)));
  }
  return { uids: [...uids].sort((a, b) => a - b), gids: [...gids].sort((a, b) => a - b) };
};

/**
 * What an access is judged by when a reach is evaluated: who it is, its groups, its share link's
 * own uid, whether that link is live, the group it shows things as, whether it is an administrator
 * and whether it sees hidden nodes. Two accesses with the same key are admitted by the same formulas.
 */
export const reachAccessKey = (access: Access, now = Date.now()): string =>
  `${access.uid}|${[...new Set(access.gids)].sort((a, b) => a - b).join(',')}|${access.link?.uid ?? ''}|${access.link === undefined || linkLive(access, now) ? 1 : 0}|${
    access.showAs ?? ''
  }|${isAdmin(access) ? 1 : 0}|${access.seesHidden === true ? 1 : 0}`;
