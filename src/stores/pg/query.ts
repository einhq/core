/**
 * NodeQuery → parameterized SQL.
 *
 * This path carries user input from the search box, so every value is bound as
 * `$n`. Attribute *names* are validated against a strict charset instead, since
 * they form a JSONB path that cannot be parameterized.
 *
 * Text projections are compared under `COLLATE "C"` so ranges are byte-ordered;
 * an order in a language's collation sorts under ICU's for that language
 * (`"sv-x-icu"`) instead, its cursor too. The DDL in `createSchema` must use the identical expression or the
 * planner won't match the index.
 */

import { type Access, isAdmin, linkLive, listingAccess, showAsParts } from '../../lib/access/mod.ts';
import { MODE_HIDDEN } from '../../lib/mode/mod.ts';
import { OLD_TIER_NAMES } from '../../registries/file/tier.ts';
import type { NodeId } from '../../vfs/node.ts';
import type { StoreAggregateQuery, StoreNodeQuery, StorePositionGridQuery, StoreScope } from '../../vfs/node-store.ts';
import { NODE_TYPE_SOFTLINK } from '../../vfs/types/softlink.ts';
import {
  assertValidAttrRef,
  type AttrCondition,
  type AttrRef,
  attrRefPaths,
  isColumnGroup,
  MATCH_EXTENSION,
  type NodeQueryCollation,
  prefixUpperBound,
  validateAggregateExtras,
  validateAggregateGroup,
} from '../../vfs/query.ts';

export type SqlQuery = { text: string; values: unknown[] };

/** Cycle guard for the recursive walks over the hierarchy; real trees are nowhere near this. */
export const MAX_PATH_DEPTH = 64;

/**
 * The attr an index per language holds each node type's rows in order of
 * (`<attrs>_type_name_sorted_<language>_idx`, over the attrs table's `node_type`): the name, as
 * search sorts names.
 */
export const TYPED_ORDER_REF: AttrRef = 'name';

/** The tables a statement over a subtree walks besides the attrs. */
export type TreeTables = { nodes: string; hierarchy: string };

/**
 * Text projection of an attr ref. Shared by the query builder and the DDL, so
 * the index expression and the query expression are textually identical.
 *
 * `column` defaults to the unqualified name used in index definitions;
 * PostgreSQL normalizes the alias away, so `a.attributes` and `attributes`
 * produce the same stored expression.
 */
export const attrTextExpr = (ref: AttrRef, column = 'attributes'): string => {
  assertValidAttrRef(ref);
  const projections = attrRefPaths(ref).map((path) => {
    const parent = path.slice(0, -1).reduce((expr, segment) => `${expr}->'${segment}'`, column);
    return `${parent}->>'${path[path.length - 1]}'`;
  });
  return projections.length === 1 ? projections[0] : `COALESCE(${projections.join(', ')})`;
};

/** JSON projection used where the value's JSON type matters (aggregate sums). */
const attrJsonExpr = (ref: AttrRef, column: string): string => {
  assertValidAttrRef(ref);
  const projections = attrRefPaths(ref).map((path) => {
    const expr = path.reduce((parent, segment) => `${parent}->'${segment}'`, column);
    // JSON null is a value to `COALESCE`, but AttrRef treats it as absent.
    return `NULLIF(${expr}, 'null'::jsonb)`;
  });
  return projections.length === 1 ? projections[0] : `COALESCE(${projections.join(', ')})`;
};

/** The attr as a JSON array, for reading it element by element: a scalar becomes a one-element array. */
const attrElementsExpr = (ref: AttrRef, column: string): string => {
  const json = attrJsonExpr(ref, column);
  return `CASE WHEN jsonb_typeof(${json}) = 'array' THEN ${json} ELSE jsonb_build_array(${json}) END`;
};

/** PostgreSQL's collation for each of `NodeQueryCollation`'s; ICU's, as the memory store's `Intl.Collator` is. */
const SQL_COLLATIONS: Record<NodeQueryCollation, string> = { bytes: 'C', en: 'en-x-icu', sv: 'sv-x-icu' };

/** The same projection, collated for ordering and range comparisons. */
export const attrSortExpr = (ref: AttrRef, column = 'attributes', collation: NodeQueryCollation = 'bytes'): string =>
  `(${attrTextExpr(ref, column)}) COLLATE "${SQL_COLLATIONS[collation]}"`;

/**
 * `MatchRank` of the projection against a bound text: the same ladder as `matchRank`, with
 * `MATCH_EXTENSION`'s pattern. `lower()` folds case as ILIKE does.
 */
const matchRankExpr = (expr: string, match: string, params: ParamList): string => {
  const folded = `lower(${expr})`;
  const wanted = params.bind(match.toLowerCase());
  return `CASE WHEN ${folded} = ${wanted} OR regexp_replace(${folded}, '${MATCH_EXTENSION.source}', '') = ${wanted} THEN '0'` +
    ` WHEN ${folded} LIKE ${params.bind(`${escapeLike(match.toLowerCase())}%`)} THEN '1'` +
    ` WHEN strpos(${folded}, ${wanted}) > 0 THEN '2' ELSE '3' END COLLATE "C"`;
};

/**
 * A `contains` value is a string to find, not a pattern to match, so LIKE's
 * metacharacters are escaped into literals. The escape character is LIKE's
 * default backslash, which needs escaping first.
 */
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export class ParamList {
  readonly values: unknown[] = [];

  bind(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

const conditionSql = (cond: AttrCondition, params: ParamList, column: string): string => {
  const expr = attrTextExpr(cond.ref, column);
  const sortExpr = attrSortExpr(cond.ref, column);

  switch (cond.op) {
    case 'exists':
      return `(${expr}) IS NOT NULL`;
    case 'missing':
      return `(${expr}) IS NULL`;
    case 'eq':
      return `${sortExpr} = ${params.bind(String(cond.value))}`;
    case 'ne':
      // Missing must count as "not equal" (see query-eval.ts), so the NULL is
      // coalesced away rather than propagating through the comparison.
      return `COALESCE(${expr}, '') COLLATE "C" <> ${params.bind(String(cond.value))}`;
    case 'gte':
      return `${sortExpr} >= ${params.bind(String(cond.value))}`;
    case 'gt':
      return `${sortExpr} > ${params.bind(String(cond.value))}`;
    case 'lte':
      return `${sortExpr} <= ${params.bind(String(cond.value))}`;
    case 'lt':
      return `${sortExpr} < ${params.bind(String(cond.value))}`;
    case 'prefix': {
      const upper = prefixUpperBound(cond.value);
      const lower = `${sortExpr} >= ${params.bind(cond.value)}`;
      return upper === undefined ? lower : `${lower} AND ${sortExpr} < ${params.bind(upper)}`;
    }
    case 'ranges':
      // No range matches nothing, as `in` with no values does.
      if (cond.value.length === 0) return 'FALSE';
      return `(${cond.value.map(([from, to]) => `(${sortExpr} >= ${params.bind(from)} AND ${sortExpr} < ${params.bind(to)})`).join(' OR ')})`;
    case 'contains':
      // `expr`, not `sortExpr`: ILIKE has no use for a byte collation, and the
      // trigram index is built on the uncollated projection — the two
      // expressions must be textually identical or the planner will not match
      // them and every name search falls back to a sequential scan.
      return `(${expr}) ILIKE ${params.bind(`%${escapeLike(cond.value)}%`)}`;
    case 'in':
      return `${sortExpr} = ANY(${params.bind(cond.value.map(String))})`;
    case 'has':
      return `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${attrElementsExpr(cond.ref, column)}) e(value) WHERE e.value = ${params.bind(String(cond.value))})`;
  }
};

/**
 * The recursive walk from `roots` down through every node that is neither a file nor a softlink:
 * the nodes whose children are within the roots (`NodeQuery.within`). The roots are at depth 0.
 */
const treeCte = (name: string, roots: string, tables: TreeTables): string => `
  ${name}(id, depth) AS (
    SELECT unnest(${roots}::varchar[]), 0
    UNION ALL
    SELECT h.child_id, t.depth + 1
    FROM ${name} t
    JOIN ${tables.hierarchy} h ON h.parent_id = t.id
    JOIN ${tables.nodes} c ON c.id = h.child_id
    WHERE c.type <> 'file' AND c.softlink IS NULL AND t.depth < ${MAX_PATH_DEPTH}
  )`;

/** `name`: the distinct nodes within `roots`, materialized once for the statement that joins it. */
const membersCte = (name: string, roots: string, tables: TreeTables): string => `
  ${treeCte(`${name}_tree`, roots, tables)},
  ${name} AS MATERIALIZED (
    SELECT DISTINCT h.child_id AS id FROM ${name}_tree t JOIN ${tables.hierarchy} h ON h.parent_id = t.id
  )`;

/**
 * A scope as the statements take it: the store has walked `notWithinIds`' trees into `excluded`,
 * their nodes that children lie within (`buildTreeSql`), which it keeps between statements.
 */
export type SqlScope = StoreScope & { excluded?: NodeId[] };

/**
 * What a scope adds to a statement over `attrs a`: the CTEs, the relation to read the attrs rows
 * from — the members joined to the attrs for `withinId` — and an anti-join for `notWithinIds`, on
 * the row's own id or, with `notWithinBy`, on the id that attr names.
 *
 * The anti-join asks the hierarchy whether a row hangs under one of the excluded trees' nodes,
 * handed over as a bound array. A CTE scan cannot run in a parallel worker, so joining the
 * excluded members themselves would make an aggregate over the whole table serial; the array is
 * handed to the workers, each of which hashes the edges under it off an index led by `parent_id`.
 */
const scopeSql = (scope: SqlScope & { notWithinBy?: AttrRef }, params: ParamList, attrsTable: string, tables: TreeTables | undefined) => {
  const ctes: string[] = [];
  const clauses: string[] = [];
  let from = `${attrsTable} a`;
  const scoped = scope.withinId !== undefined || (scope.notWithinIds?.length ?? 0) > 0;
  if (scoped && !tables) throw new Error('a scoped query needs the hierarchy tables');
  if (scope.withinId !== undefined) {
    ctes.push(membersCte('within_members', params.bind([scope.withinId]), tables!));
    from = `within_members m JOIN ${attrsTable} a ON a.node_id = m.id`;
  }
  if (scope.notWithinIds?.length) {
    if (scope.excluded === undefined) throw new Error('a query leaving trees out needs their nodes walked (buildTreeSql)');
    const judged = scope.notWithinBy === undefined ? 'a.node_id' : `(${attrTextExpr(scope.notWithinBy, 'a.attributes')})`;
    clauses.push(`NOT EXISTS (SELECT 1 FROM ${tables!.hierarchy} x WHERE x.child_id = ${judged} AND x.parent_id = ANY(${params.bind(scope.excluded)}::varchar[]))`);
  }
  return { with: ctes.length > 0 ? `WITH RECURSIVE ${ctes.join(',')}` : '', from, clauses };
};

/** What each level is in a mode's owner, group and other bits, and the modes of an access list's entry that grant it. */
const LEVEL_BITS = {
  r: { owner: 256, group: 32, other: 4, acl: [4, 5, 6, 7] },
  x: { owner: 64, group: 8, other: 1, acl: [1, 3, 5, 7] },
} as const;

/** `grantsSql` for read. */
export const readsSql = (row: string, reader: Access, params: ParamList): string => grantsSql(row, reader, params, 'r');

/**
 * Whether the node row `row` grants `reader` read or execute, as `verifyAccess` decides it: owner, group and
 * other bits, then the access list. What a share link grants — its own entries, and the owner,
 * group and entries of the account it shows things as — counts only while `linkLive`, leaving the
 * other bits. An access showing things as a group reads a row only where both its parts do
 * (`showAsParts`). A hidden row (`MODE_HIDDEN`) is read only by a reader that sees hidden things;
 * an administrator reads every other row.
 *
 * The access list is asked with one jsonpath test rather than a subquery over its elements: a
 * correlated subquery keeps an aggregate over the whole table from running in parallel workers.
 */
const grantsSql = (row: string, reader: Access, params: ParamList, level: 'r' | 'x'): string => {
  const bits = LEVEL_BITS[level];
  const parts = showAsParts(reader);
  if (parts) return `(${grantsSql(row, parts.own, params, level)} AND ${grantsSql(row, parts.group, params, level)})`;
  const shown = reader.seesHidden === true ? '' : ` AND ${row}.mode & ${MODE_HIDDEN} = 0`;
  if (isAdmin(reader)) return shown === '' ? 'TRUE' : `(${shown.slice(5)})`;
  if (reader.link !== undefined && !linkLive(reader)) return `(${row}.mode & ${bits.other} <> 0${shown})`;
  const uid = params.bind(reader.uid);
  const gids = params.bind(reader.gids);
  const uids = [...new Set([reader.uid, ...(reader.link?.uid !== undefined ? [reader.link.uid] : [])])];
  const named = [
    ...uids.map((id) => `@.uid == ${Math.trunc(id)}`),
    ...reader.gids.map((gid) => `@.gid == ${Math.trunc(gid)}`),
  ];
  const acl = named.length === 0 ? '' : `
      OR ${row}.acl @? ${params.bind(`$[*] ? ((${named.join(' || ')}) && (${bits.acl.map((mode) => `@.mode == ${mode}`).join(' || ')}))`)}::jsonpath`;
  return `((
      (${row}.uid = ${uid} AND ${row}.mode & ${bits.owner} <> 0)
      OR (${row}.gid = ANY(${gids}::int[]) AND ${row}.mode & ${bits.group} <> 0)
      OR ${row}.mode & ${bits.other} <> 0${acl})${shown})`;
};

/** `typed`: the one type of `types` is matched on the attrs row's own `node_type`. */
const whereClauses = (
  query: { types?: string[]; where?: AttrCondition[]; birthUid?: number; hidden?: boolean },
  params: ParamList,
  column: string,
  typed = false,
): string[] => {
  const clauses: string[] = [];
  if (typed) {
    clauses.push(`a.node_type = ${params.bind(query.types![0])}`);
  } else if (query.types && query.types.length > 0) {
    clauses.push(`n.type = ANY(${params.bind(query.types)})`);
  }
  if (query.birthUid !== undefined) {
    clauses.push(`n.birth_uid = ${params.bind(query.birthUid)}`);
  }
  if (query.hidden) clauses.push(`n.mode & ${MODE_HIDDEN} <> 0`);
  for (const cond of query.where ?? []) {
    clauses.push(conditionSql(cond, params, column));
  }
  return clauses;
};

/** The columns a query row is read from, `sort_value` last. */
const rowColumns = (sortExpr: string): string => `
      n.id, n.type, n.mode, n.uid, n.gid, n.acl, n.softlink, n.tier,
      n.birth_uid, n.change_uid, n.mod_uid,
      extract(epoch FROM n.birth_time) * 1000 AS birth_time,
      extract(epoch FROM n.change_time) * 1000 AS change_time,
      extract(epoch FROM n.mod_time) * 1000 AS mod_time,
      a.attributes,
      ${sortExpr} AS sort_value`;

/** The rows `reader` may read and reach: reach one of `admitted`, the classes admitting it. */
const readerClauses = (reader: Access | undefined, admitted: number[] | undefined, params: ParamList): string[] => {
  if (reader === undefined) return [];
  if (admitted === undefined) throw new Error('a query for a reader needs the classes admitting it');
  // A bound array, which the planner hashes once.
  return [`n.reach = ANY(${params.bind(admitted)}::int[])`, readsSql('n', reader, params)];
};

/**
 * Of the softlinks a query may answer, those in a folder `reader` gets to and may list, as listing it
 * asks (`listingAccess`): a softlink is made readable by all, and its name and target are the
 * folder's to tell. Nothing for a query whose `types` name no softlink, nor for an administrator,
 * who lists every folder it gets to.
 */
const listedLinkClauses = (
  query: { types?: string[]; reader?: Access },
  admitted: number[] | undefined,
  params: ParamList,
  tables: TreeTables | undefined,
): string[] => {
  const { reader, types } = query;
  if (reader === undefined || isAdmin(reader) || (types?.length && !types.includes(NODE_TYPE_SOFTLINK))) return [];
  if (!tables) throw new Error('a query for a reader that may answer softlinks needs the hierarchy tables');
  const listed = (tail = '') =>
    `EXISTS (
        SELECT 1 FROM ${tables.hierarchy} lh JOIN ${tables.nodes} lp ON lp.id = lh.parent_id
        WHERE lh.child_id = n.id AND lp.reach = ANY(${params.bind(admitted)}::int[])
          AND ${grantsSql('lp', reader, params, 'x')} AND ${readsSql('lp', listingAccess(reader), params)}${tail})`;
  if (types?.length === 1) return [listed()];
  // `OFFSET 0` keeps it a lookup per softlink: the planner would otherwise read the whole hierarchy
  // into a hash first, for a page that may hold no softlink.
  return [`(n.type <> ${params.bind(NODE_TYPE_SOFTLINK)} OR ${listed(' OFFSET 0')})`];
};

/**
 * No link-count join, unlike `getNodeQuery`: a query row's `count` is 0. A scope reads the
 * members of `withinId` materialized (plan P1, see `PgStore.queryNodes`) and leaves out those of
 * `notWithinIds`; it needs the `hierarchy` table. A `reader` keeps the rows whose reach is one of
 * `admitted` and that it may read, and of the softlinks those in a folder it may list, which needs
 * the `hierarchy` table too.
 *
 * One type ordered by `TYPED_ORDER_REF` in a language is matched on `a.node_type`, with `=`: the
 * language's index over the type and the name then holds the rows in the order asked for, which it
 * does not for `= ANY`.
 *
 * An unscoped query in id order with an `in` on an attr that leads an index (`indexed`) is read
 * value by value: a lateral `=` lookup per value, each taking at most `limit` rows in id order,
 * then the first `limit` of them all. Its plan is an index lookup per value however many values
 * there are, where `= ANY` over a long list may be planned as a walk of the whole table.
 *
 * `until` ends a query in id order at that id, itself included.
 */
export const buildQuerySql = (
  query: StoreNodeQuery & SqlScope & { until?: NodeId },
  nodesTable: string,
  attrsTable: string,
  hierarchyTable?: string,
  indexed?: (ref: AttrRef) => boolean,
  admitted?: number[],
): SqlQuery => {
  const params = new ParamList();
  const column = 'a.attributes';
  const tables = hierarchyTable === undefined ? undefined : { nodes: nodesTable, hierarchy: hierarchyTable };
  const unscoped = query.withinId === undefined && !query.notWithinIds?.length;
  const each = !query.orderBy && unscoped && query.until === undefined && indexed ? (query.where ?? []).findIndex((cond) => cond.op === 'in' && indexed(cond.ref)) : -1;
  if (each >= 0) return buildEachSql(query, each, nodesTable, attrsTable, tables, admitted);
  const typed = query.types?.length === 1 && query.orderBy !== undefined && query.orderBy.match === undefined &&
    (query.orderBy.collation ?? 'bytes') !== 'bytes' &&
    attrTextExpr(query.orderBy.ref, column) === attrTextExpr(TYPED_ORDER_REF, column);
  const clauses = whereClauses(query, params, column, typed);
  const scope = scopeSql(query, params, attrsTable, tables);
  clauses.push(...scope.clauses, ...readerClauses(query.reader, admitted, params), ...listedLinkClauses(query, admitted, params, tables));

  const sortExpr = !query.orderBy
    ? null
    : query.orderBy.match !== undefined
    ? matchRankExpr(attrTextExpr(query.orderBy.ref, column), query.orderBy.match, params)
    : attrSortExpr(query.orderBy.ref, column, query.orderBy.collation);
  const dir = query.orderBy?.dir ?? 'asc';
  const cmp = dir === 'desc' ? '<' : '>';

  if (sortExpr) {
    // Rows without the ordering attr are excluded, matching runQuery(). A
    // range on that same attr already says so — NULL compares as neither — and
    // spelling it twice costs more than words: the planner treats the two as
    // independent and multiplies their selectivities, under-counting a seek by
    // the attr's null fraction all over again.
    const ranged = (query.where ?? []).some((cond) =>
      JSON.stringify(cond.ref) === JSON.stringify(query.orderBy!.ref) && ['gte', 'gt', 'lte', 'lt', 'eq', 'prefix', 'in', 'ranges'].includes(cond.op)
    );
    if (!ranged) clauses.push(`(${attrTextExpr(query.orderBy!.ref, column)}) IS NOT NULL`);
  }

  // The cursor names `a.node_id`, not `n.id` alone: the join makes them equal, but PostgreSQL carries
  // only equalities across a join, so a bound on `n.id` reaches an attrs index scan as a filter
  // and every page reads the walk from its start again. In id order it names both, or a merge join
  // reads the nodes from their start for every page.
  if (query.after) {
    if (sortExpr) {
      clauses.push(`(${sortExpr}, a.node_id) ${cmp} (${params.bind(query.after.value ?? '')}, ${params.bind(query.after.id)})`);
    } else {
      const id = params.bind(query.after.id);
      clauses.push(`a.node_id ${cmp} ${id}`, `n.id ${cmp} ${id}`);
      // And the members before the cursor are dropped before their rows are looked up.
      if (query.withinId !== undefined) clauses.push(`m.id ${cmp} ${id}`);
    }
  }
  if (query.until !== undefined) {
    const id = params.bind(query.until);
    clauses.push(`a.node_id <= ${id}`, `n.id <= ${id}`);
  }

  const orderBy = sortExpr ? `${sortExpr} ${dir.toUpperCase()}, n.id ${dir.toUpperCase()}` : `n.id ${dir.toUpperCase()}`;

  const rows = `
    SELECT ${rowColumns(sortExpr ?? 'NULL')}
    FROM ${scope.from}
    JOIN ${nodesTable} n ON n.id = a.node_id
    ${clauses.length > 0 ? `WHERE ${clauses.join('\n      AND ')}` : ''}`;
  const limit = params.bind(query.limit);

  // `OFFSET 0` has the members' rows found before they are ordered. Without it the planner may serve
  // the order from an index over the whole table and look for members along it, which reads the
  // store to its end when fewer than `limit` match.
  const text = query.withinId !== undefined
    ? `
    ${scope.with}
    SELECT * FROM (${rows}
    OFFSET 0) x
    ORDER BY ${sortExpr ? `x.sort_value ${dir.toUpperCase()}, ` : ''}x.id ${dir.toUpperCase()}
    LIMIT ${limit}
  `
    : `${rows}
    ORDER BY ${orderBy}
    LIMIT ${limit}
  `;

  return { text, values: params.values };
};

/** `buildQuerySql`'s value-by-value read of the condition `each` (an `in`), for an unscoped query in id order. */
const buildEachSql = (query: StoreNodeQuery, each: number, nodesTable: string, attrsTable: string, tables?: TreeTables, admitted?: number[]): SqlQuery => {
  const params = new ParamList();
  const column = 'a.attributes';
  const where = query.where ?? [];
  const cond = where[each] as Extract<AttrCondition, { op: 'in' }>;
  const values = params.bind([...new Set(cond.value.map(String))]);
  const clauses = whereClauses({ ...query, where: where.filter((_, i) => i !== each) }, params, column);
  clauses.push(`${attrSortExpr(cond.ref, column)} = k.v`, ...readerClauses(query.reader, admitted, params), ...listedLinkClauses(query, admitted, params, tables));
  if (query.after) clauses.push(`a.node_id > ${params.bind(query.after.id)}`);
  const limit = params.bind(query.limit);
  const text = `
    SELECT x.* FROM unnest(${values}::text[]) AS k(v)
    CROSS JOIN LATERAL (
      SELECT ${rowColumns('NULL')}
      FROM ${attrsTable} a
      JOIN ${nodesTable} n ON n.id = a.node_id
      WHERE ${clauses.join('\n        AND ')}
      ORDER BY a.node_id ASC
      LIMIT ${limit}
    ) x
    ORDER BY x.id ASC
    LIMIT ${limit}
  `;
  return { text, values: params.values };
};

/** `tierOf` in SQL, over a node `n` and its attrs, by the tier's name now (`tierName`): an attr counts as set when JavaScript holds its value truthy. */
const tierExpr = (column: string): string => {
  const isSet = (attr: string) => `COALESCE(${column}->'${attr}', 'null') NOT IN ('null', 'false', '0', '""')`;
  const renamed = Object.entries(OLD_TIER_NAMES).map(([old, now]) => `WHEN '${old}' THEN '${now}'`).join(' ');
  return `COALESCE(CASE n.tier ${renamed} ELSE n.tier END, CASE WHEN ${isSet('sourceId')} AND NOT ${isSet('frozen')} THEN 'volatile' ELSE 'safe' END)`;
};

/**
 * One `GROUP BY` over the attrs (an `each` group a lateral join over the array's elements), with a `FILTER`ed count per entry of `counts` (`c_<i>`, in their
 * order) and `minCount` as a `HAVING`. A scope reads only the members of `withinId` and leaves out
 * those of `notWithinIds`; it needs the `hierarchy` table. A `reader` counts the rows whose reach
 * is one of `admitted`, the classes admitting it, and that it may read, a softlink only in a folder
 * it may list.
 *
 * `exceptLinks` leaves the softlinks out, for the caller to count in a statement of their own: judging
 * their folders takes a subquery per row, which would keep a count of every type from running in
 * parallel workers.
 */
export const buildAggregateSql = (
  query: StoreAggregateQuery & SqlScope & { exceptLinks?: boolean },
  nodesTable: string,
  attrsTable: string,
  hierarchyTable?: string,
  admitted?: number[],
): SqlQuery => {
  const params = new ParamList();
  const column = 'a.attributes';
  const clauses = whereClauses(query, params, column);
  if (query.ids !== undefined) clauses.push(`a.node_id = ANY(${params.bind([...new Set(query.ids)])})`);
  validateAggregateExtras(query);
  const tables = hierarchyTable === undefined ? undefined : { nodes: nodesTable, hierarchy: hierarchyTable };
  const scope = scopeSql(query, params, attrsTable, tables);
  clauses.push(...scope.clauses);
  const withSql = scope.with;
  clauses.push(...readerClauses(query.reader, admitted, params));
  if (query.exceptLinks) clauses.push(`n.type <> ${params.bind(NODE_TYPE_SOFTLINK)}`);
  else clauses.push(...listedLinkClauses(query, admitted, params, tables));

  // `n` is only referenced by the type filter, and PostgreSQL cannot elide an
  // inner join on a FK — so joining unconditionally would make every types-less
  // aggregate pay for a join it never reads. buildQuerySql always needs the
  // join, for the node columns it selects.
  let needsNodes = (query.types?.length ?? 0) > 0 || query.birthUid !== undefined || query.hidden === true || query.reader !== undefined || query.exceptLinks === true;
  if (query.group.length === 0) throw new Error('aggregate requires at least one group');
  query.group.forEach(validateAggregateGroup);

  const laterals: string[] = [];
  const groupExprs = query.group.map((group) => {
    if (isColumnGroup(group)) {
      // The attrs row carries the id, so only the others need the join. No key
      // is ever NULL, and every node has an attrs row, so the count needs no
      // null guard.
      if (group.column === 'id') return 'a.node_id';
      needsNodes = true;

      if (group.column === 'birthtime') {
        return `to_char(n.birth_time, '${group.truncate === 'year' ? 'YYYY' : 'YYYY-MM'}')`;
      }
      if (group.column === 'tier') return tierExpr(column);
      return `n.${group.column}`;
    }

    // Interpolated rather than bound: LEFT()'s length argument needs a resolved
    // integer type, and this is a validated number, not user text.
    const cut = (expr: string) => group.prefixLength === undefined ? expr : `LEFT(${expr}, ${group.prefixLength})`;

    if (group.each) {
      // One row per distinct element; a node whose attr is absent, or an empty array, has none and
      // drops out like a missing value does. A scalar is read as a one-element array.
      const alias = `e_${laterals.length}`;
      laterals.push(
        `CROSS JOIN LATERAL (SELECT DISTINCT ${cut('value')} AS value FROM jsonb_array_elements_text(` +
          `${attrElementsExpr(group.ref, column)}) WHERE value IS NOT NULL) ${alias}`,
      );
      return `${alias}.value`;
    }

    const expr = attrTextExpr(group.ref, column);
    if (group.missing !== undefined) return `COALESCE(${cut(expr)}, ${params.bind(group.missing)}::text)`;
    clauses.push(`(${expr}) IS NOT NULL`);
    return cut(expr);
  });

  // Guarded by jsonb_typeof rather than cast-and-hope: `->>` yields text, and a
  // non-numeric value there aborts the whole aggregate rather than skipping the
  // row. Rows that fail the guard still count, they just add nothing.
  let sumExpr = '';
  if (query.sum !== undefined) {
    const jsonExpr = attrJsonExpr(query.sum, column);
    const textExpr = attrTextExpr(query.sum, column);
    const numeric = `CASE WHEN jsonb_typeof(${jsonExpr}) = 'number' THEN (${textExpr})::numeric END`;
    sumExpr = `, COALESCE(SUM(${numeric}), 0) AS sum`;
  }

  const countExprs = Object.values(query.counts ?? {}).map((conditions, i) => {
    const filter = conditions.map((cond) => conditionSql(cond, params, column));
    return `, COUNT(*) FILTER (WHERE ${filter.length > 0 ? filter.join(' AND ') : 'true'}) AS c_${i}`;
  }).join('');
  const having = query.minCount !== undefined ? `HAVING COUNT(*) >= ${params.bind(query.minCount)}` : '';

  const text = `
    ${withSql}
    SELECT ${groupExprs.map((expr, i) => `${expr} AS key_${i}`).join(', ')}, COUNT(*) AS count${sumExpr}${countExprs}
    FROM ${scope.from}
    ${needsNodes ? `JOIN ${nodesTable} n ON n.id = a.node_id` : ''}
    ${laterals.join('\n    ')}
    ${clauses.length > 0 ? `WHERE ${clauses.join('\n      AND ')}` : ''}
    GROUP BY ${groupExprs.map((_, i) => i + 1).join(', ')}
    ${having}
    ORDER BY ${groupExprs.map((_, i) => i + 1).join(', ')}
  `;

  return { text, values: params.values };
};

/** The nodes of the trees from `roots` that children lie within: the roots and every node below that is neither a file nor a softlink. */
export const buildTreeSql = (roots: NodeId[], tables: TreeTables): SqlQuery => ({
  text: `
    WITH RECURSIVE ${treeCte('tree', '$1', tables)}
    SELECT DISTINCT id FROM tree
  `,
  values: [roots],
});

/**
 * How many nodes are within `rootId`, up to `cap`: the member edges of the tree, read lazily, so
 * the walk stops after `cap` of them. A node linked twice within counts twice.
 */
export const buildScopeSizeSql = (rootId: NodeId, cap: number, tables: TreeTables): SqlQuery => ({
  text: `
    WITH RECURSIVE ${treeCte('tree', '$1', tables)}
    SELECT count(*) AS size
    FROM (SELECT 1 FROM tree t JOIN ${tables.hierarchy} h ON h.parent_id = t.id LIMIT $2) members
  `,
  values: [[rootId], cap],
});

/** The id of the `count`th row after the id `after`, in id order; no row when fewer are left. */
export const buildIdAheadSql = (after: NodeId | undefined, count: number, attrsTable: string): SqlQuery => ({
  text: `SELECT node_id AS id FROM ${attrsTable} WHERE node_id > $1 ORDER BY node_id OFFSET $2 LIMIT 1`,
  values: [after ?? '', count - 1],
});

/**
 * Which of `roots` each of `ids` lies within: one recursive walk up the hierarchy from the parents
 * of the ids, through nodes that are neither files nor softlinks, ending at any of `stops`. A
 * file's own child stops at its file and reaches no root; a node linked in two places reaches what
 * either path reaches. A root the walk passes on its way to a stop is recorded too. Rows are
 * `(origin, at)`: `at` a root that `origin` is within.
 *
 * The walk starts once per distinct parent rather than once per id: a batch read in time order is
 * mostly a few albums' pictures, which share every ancestor.
 */
export const buildUpwalkSql = (ids: NodeId[], roots: NodeId[], stops: NodeId[], tables: TreeTables): SqlQuery => ({
  text: `
    WITH RECURSIVE parent AS MATERIALIZED (
      SELECT h.child_id AS origin, h.parent_id AS at FROM ${tables.hierarchy} h WHERE h.child_id = ANY($1)
    ),
    up(start, at, depth) AS (
      SELECT DISTINCT at, at, 1 FROM parent
      UNION ALL
      SELECT up.start, h.parent_id, up.depth + 1
      FROM up
      JOIN ${tables.nodes} p ON p.id = up.at
      JOIN ${tables.hierarchy} h ON h.child_id = up.at
      WHERE up.at <> ALL($3) AND p.type <> 'file' AND p.softlink IS NULL AND up.depth < ${MAX_PATH_DEPTH}
    )
    SELECT DISTINCT parent.origin, up.at FROM parent JOIN up ON up.start = parent.at WHERE up.at = ANY($2)
  `,
  values: [ids, roots, stops],
});

/**
 * A position grid (`NodeStore.gridPositions`) in one statement. `within` writes the registry's
 * `SELECT` of the positions in the box (`PositionRegistryIf.withinSql`).
 *
 * `owned` is each position with each of its owners, read once: by the walk that finds the owners
 * within `notWithinIds`, and by the count. The walk goes up from the owners' parents, once per
 * distinct parent, as `buildUpwalkSql`'s does: thousands of pictures lie in a few hundred folders,
 * where the trees left out may hold far more nodes than the box has positions. `OFFSET 0` keeps each
 * step of it a lookup by index: the planner takes every position's owner for a folder of its own,
 * and would read the whole nodes table for them. `NOT IN` and `IS TRUE` keep the two membership
 * tests hashed: for a reader the planner expects a handful of rows, and would join them by
 * comparing every position with every folder.
 */
export const buildPositionGridSql = (
  query: StorePositionGridQuery,
  within: (bind: (value: unknown) => string) => string,
  tables: TreeTables & { attrs: string },
  admitted?: number[],
): SqlQuery => {
  const params = new ParamList();
  const { reader } = query;
  const judged = (query.where?.length ?? 0) > 0;
  const scoped = (query.notWithinIds?.length ?? 0) > 0;
  const from = `(${within((value) => params.bind(value))}) p`;

  const columns = ['p.id', 'p.lat', 'p.lng', 'l.parent_id AS owner'];
  const joins: string[] = [];
  const clauses: string[] = [];
  if (reader !== undefined) {
    joins.push(`JOIN ${tables.nodes} n ON n.id = p.id`, `JOIN ${tables.nodes} o ON o.id = l.parent_id`);
    clauses.push(...readerClauses(reader, admitted, params), `o.reach = ANY(${params.bind(admitted)}::int[])`, grantsSql('o', reader, params, 'x'));
    if (judged) clauses.push(readsSql('o', reader, params));
  }
  if (judged) {
    joins.push(`JOIN ${tables.attrs} a ON a.node_id = l.parent_id`);
    columns.push(`(${query.where!.map((cond) => conditionSql(cond, params, 'a.attributes')).join(' AND ')}) AS met`);
    columns.push(`${query.firstBy === undefined ? 'NULL::text' : attrTextExpr(query.firstBy, 'a.attributes')} AS first`);
  }
  if (query.ownerIds !== undefined) {
    clauses.push(`p.id IN (SELECT w.child_id FROM ${tables.hierarchy} w WHERE w.parent_id = ANY(${params.bind(query.ownerIds)}::varchar[]))`);
  }

  let walk = '';
  let listed = '';
  if (scoped) {
    const roots = `${params.bind(query.notWithinIds)}::varchar[]`;
    columns.push('h.parent_id AS at');
    joins.push(`LEFT JOIN ${tables.hierarchy} h ON h.child_id = l.parent_id`);
    walk = `,
    up(start, at, depth) AS (
      SELECT DISTINCT at, at, 1 FROM owned WHERE at IS NOT NULL
      UNION ALL
      SELECT up.start, above.parent_id, up.depth + 1
      FROM up
      CROSS JOIN LATERAL (
        SELECT h.parent_id FROM ${tables.hierarchy} h JOIN ${tables.nodes} c ON c.id = h.child_id
        WHERE h.child_id = up.at AND c.type <> 'file' AND c.softlink IS NULL
        OFFSET 0
      ) above
      WHERE up.at <> ALL(${roots}) AND up.depth < ${MAX_PATH_DEPTH}
    )`;
    listed = `WHERE owner NOT IN (SELECT owner FROM owned WHERE (at IN (SELECT start FROM up WHERE at = ANY(${roots}))) IS TRUE)`;
  }

  const cell = `${params.bind(query.cell)}::float8`;
  const ids = query.listUpTo === undefined ? '' : `,
      CASE WHEN SUM(COUNT(*)) OVER () <= ${params.bind(query.listUpTo)}::bigint THEN array_agg(id::text) END AS ids`;
  const text = `
    WITH RECURSIVE owned AS MATERIALIZED (
      SELECT ${columns.join(', ')}
      FROM ${from}
      JOIN ${tables.hierarchy} l ON l.child_id = p.id
      ${joins.join('\n      ')}
      ${clauses.length > 0 ? `WHERE ${clauses.join('\n        AND ')}` : ''}
    )${walk}
    SELECT floor(lng / ${cell}) AS x, floor(lat / ${cell}) AS y, AVG(lat) AS lat, AVG(lng) AS lng, COUNT(*) AS count,
      MIN(id COLLATE "C") AS id${ids}
    FROM (
      SELECT DISTINCT ON (id) id, lat, lng${judged ? ', met' : ''}
      FROM owned
      ${listed}
      ORDER BY id${judged ? ', first COLLATE "C" ASC NULLS LAST' : ''}, owner COLLATE "C"
    ) counted
    ${judged ? 'WHERE met' : ''}
    GROUP BY 1, 2
  `;
  return { text, values: params.values };
};
