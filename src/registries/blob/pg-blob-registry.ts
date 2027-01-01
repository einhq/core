/**
 * PgBlobRegistry - PostgreSQL large object storage backend
 *
 * File content is stored as PostgreSQL large objects. A mapping table
 * ${prefix}_blobs tracks node_id -> OID associations, and ${prefix}_blobs_unrecorded
 * the objects whose new content is not recorded on their node yet.
 *
 * Large object operations (lo_*) must occur within a transaction.
 */

import { IdLockManager } from '../../lib/async/mod.ts';
import { createSha256 } from '../../lib/hash/mod.ts';
import { Buffer } from 'node:buffer';
import type { Pool } from 'pg';
import { migrate } from '../../lib/pg/mod.ts';
import { getMimeFromBuffer, MIME_SAMPLE_BYTES } from '../../lib/media/mod.ts';
import { type Content, contentChunks } from '../content.ts';
import { ensureResource, type ResourceMode, ResourceNotFoundError, type ResourceOptions } from '../types.ts';
import { PgBlobHandle } from './pg-blob-handle.ts';
import type { Retired } from '../file/types.ts';
import type { BlobRegistryIf, BlobStat, BlobStatX, Settle, WriteNote } from './types.ts';

// PostgreSQL large object mode flags
const INV_READ = 0x00040000;
const INV_WRITE = 0x00020000;

type PgBlobRegistryConfig = {
  pool: Pool;
  prefix: string;
};

export class PgBlobRegistry implements BlobRegistryIf {
  private initialized = false;
  /** Held over each change of an object, by its node id: PostgreSQL refuses two at once. */
  private locks = new IdLockManager();
  /** By node id, the notes `init` found of new content that is not recorded yet. */
  private finishedNotes = new Map<string, string>();
  /** By node id, how many handles are open on its object, and what is settled when none is. */
  private handles = new Map<string, { count: number; closed: PromiseWithResolvers<void> }>();
  /** The objects that go once no handle is open on them. */
  private retiring = new Set<string>();

  constructor(private config: PgBlobRegistryConfig) {}

  private get lobTable(): string {
    return `${this.config.prefix}_blobs`;
  }

  /** A note for each object that `replace` gave new content or that is open for writing, until that is settled. */
  private get unrecordedTable(): string {
    return `${this.config.prefix}_blobs_unrecorded`;
  }

  /**
   * Brings the tables to the registry's schema version (see `src/lib/pg/schema.ts`), and reads which
   * objects a stop left with new content that is not recorded.
   */
  async init(): Promise<void> {
    if (this.initialized) return;

    await migrate(this.config.pool, {
      mount: this.config.prefix,
      part: 'blobs',
      table: this.lobTable,
      // A change is a new migration at the end, never an edit to one here.
      migrations: [{
        name: 'table',
        run: async (client) =>
          void await client.query(`
            CREATE TABLE IF NOT EXISTS ${this.lobTable} (
              node_id TEXT PRIMARY KEY,
              loid OID NOT NULL
            )
          `),
      }, {
        name: 'unrecorded content',
        run: async (client) =>
          void await client.query(`
            CREATE TABLE IF NOT EXISTS ${this.unrecordedTable} (
              node_id TEXT PRIMARY KEY,
              note TEXT NOT NULL
            )
          `),
      }],
    });

    const { rows } = await this.config.pool.query<{ node_id: string; note: string }>(`SELECT node_id, note FROM ${this.unrecordedTable}`);
    this.finishedNotes = new Map(rows.map(({ node_id, note }) => [node_id, note]));

    this.initialized = true;
  }

  finished(): string[] {
    return [...this.finishedNotes.keys()];
  }

  async settleFinished(id: string): Promise<void> {
    const note = this.finishedNotes.get(id);
    if (note === undefined) return;
    await this.settle(id, note);
    this.finishedNotes.delete(id);
  }

  /**
   * Removes `note` of `id`, unless newer content has put its own there. The commit does not wait for the
   * disk: a note that comes back after a power cut has the next start record the same content again.
   */
  private async settle(id: string, note: string): Promise<void> {
    await this.config.pool.query(
      `DELETE FROM ${this.unrecordedTable} WHERE node_id = $1 AND note = $2 RETURNING set_config('synchronous_commit', 'off', true)`,
      [id, note],
    );
  }

  async dispose(): Promise<void> {}

  async touch(id: string, _opts: ResourceOptions): Promise<boolean> {
    return await this.locks.withLocks([id], () => this.make(id));
  }

  /** Creates the object of `id` unless it is there; false when it was. */
  private async make(id: string): Promise<boolean> {
    if (await this.exists(id)) return false;

    const client = await this.config.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT lo_create(0) AS oid');
      const oid = result.rows[0].oid;
      await client.query(
        `INSERT INTO ${this.lobTable} (node_id, loid) VALUES ($1, $2)`,
        [id, oid],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    return true;
  }

  async open(
    id: string,
    opts: ResourceOptions,
    mode?: ResourceMode,
  ): Promise<PgBlobHandle> {
    if (this.retiring.has(id)) throw new ResourceNotFoundError(id);
    const closed = this.opened(id);
    try {
      await ensureResource(this, id, opts, mode);

      const rh = new PgBlobHandle(
        id,
        opts,
        mode || 'r',
        this,
        this.config.pool,
        this.lobTable,
        this.locks,
        closed,
      );
      await rh.init();

      return rh;
    } catch (error) {
      closed();
      throw error;
    }
  }

  /** Counts a handle on the object of `id`. @returns what to call once it is closed */
  private opened(id: string): () => void {
    const handles = this.handles.get(id) ?? { count: 0, closed: Promise.withResolvers<void>() };
    this.handles.set(id, handles);
    handles.count++;
    return () => {
      if (--handles.count > 0) return;
      this.handles.delete(id);
      handles.closed.resolve();
    };
  }

  /** A handle reads the object itself with each call, so the object stays until the last is closed. */
  retire(id: string): Retired {
    const handles = this.handles.get(id);
    this.retiring.add(id);
    const remove = async () => {
      try {
        await handles?.closed.promise;
        await this.delete(id);
      } finally {
        this.retiring.delete(id);
      }
    };
    return { isRead: handles !== undefined, gone: remove() };
  }

  /**
   * Empties and writes the object in one transaction. A reader's statement sees it as it was before
   * or after; one that reads content longer than a chunk takes several, and may see some of each.
   * The transaction, and a connection, are held until the last of a stream has come.
   * @returns what to call once the new content is recorded: a note of it is committed with the content,
   * and stays until then
   */
  async replace(id: string, content: Content, _opts: ResourceOptions): Promise<Settle> {
    const note = crypto.randomUUID();
    await this.locks.withLocks([id], async () => {
      await this.make(id);
      const client = await this.config.pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [{ loid }] } = await client.query(`SELECT loid FROM ${this.lobTable} WHERE node_id = $1`, [id]);
        await client.query('SELECT lo_truncate64(lo_open($1, $2), 0)', [loid, INV_WRITE]);
        let at = 0;
        for await (const chunk of contentChunks(content)) {
          await client.query('SELECT lo_put($1, $2, $3)', [loid, at, Buffer.from(chunk)]);
          at += chunk.length;
        }
        await client.query(
          `INSERT INTO ${this.unrecordedTable} (node_id, note) VALUES ($1, $2) ON CONFLICT (node_id) DO UPDATE SET note = EXCLUDED.note`,
          [id, note],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
    return () => this.settle(id, note);
  }

  /** The note's commit does not wait for the disk: any change of the object is committed after it, and does. */
  async noteWrite(id: string, opts: ResourceOptions): Promise<WriteNote> {
    await ensureResource(this, id, opts, 'w');
    const note = crypto.randomUUID();
    // A row that was updated, not made, has the transaction that did so as its xmax
    const { rows: [{ is_overdue }] } = await this.config.pool.query<{ is_overdue: boolean }>(
      `INSERT INTO ${this.unrecordedTable} (node_id, note) VALUES ($1, $2) ON CONFLICT (node_id) DO UPDATE SET note = EXCLUDED.note
       RETURNING xmax <> 0 AS is_overdue, set_config('synchronous_commit', 'off', true)`,
      [id, note],
    );
    return { settle: () => this.settle(id, note), isOverdue: is_overdue };
  }

  async exists(id: string): Promise<boolean> {
    const client = await this.config.pool.connect();
    try {
      const result = await client.query(
        `SELECT 1 FROM ${this.lobTable} WHERE node_id = $1`,
        [id],
      );
      return result.rows.length > 0;
    } finally {
      client.release();
    }
  }

  async stat(id: string): Promise<BlobStat> {
    const client = await this.config.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `SELECT loid FROM ${this.lobTable} WHERE node_id = $1`,
        [id],
      );
      if (row.rows.length === 0) {
        await client.query('COMMIT');
        throw new ResourceNotFoundError(id);
      }
      const oid = row.rows[0].loid;
      const fdResult = await client.query(
        'SELECT lo_open($1, $2) AS fd',
        [oid, INV_READ],
      );
      const fd = fdResult.rows[0].fd;
      const sizeResult = await client.query(
        'SELECT lo_lseek64($1, 0, 2) AS size',
        [fd],
      );
      await client.query('SELECT lo_close($1)', [fd]);
      await client.query('COMMIT');
      return { size: Number(sizeResult.rows[0].size) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async statX(id: string): Promise<BlobStatX> {
    const client = await this.config.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `SELECT loid FROM ${this.lobTable} WHERE node_id = $1`,
        [id],
      );
      if (row.rows.length === 0) {
        await client.query('COMMIT');
        throw new ResourceNotFoundError(id);
      }
      const oid = row.rows[0].loid;
      const fdResult = await client.query(
        'SELECT lo_open($1, $2) AS fd',
        [oid, INV_READ],
      );
      const fd = fdResult.rows[0].fd;

      const hasher = createSha256();
      const chunkSize = 64 * 1024;
      let size = 0;
      let firstBytes = new Uint8Array(0);

      while (true) {
        const result = await client.query(
          'SELECT loread($1, $2) AS data',
          [fd, chunkSize],
        );
        const chunk = result.rows[0].data as Buffer;
        if (!chunk || chunk.length === 0) break;

        const bytes = new Uint8Array(chunk);
        hasher.update(bytes);
        size += bytes.length;

        if (firstBytes.byteLength < MIME_SAMPLE_BYTES) {
          const remaining = MIME_SAMPLE_BYTES - firstBytes.byteLength;
          const slice = bytes.subarray(0, remaining);
          const tmp = new Uint8Array(firstBytes.byteLength + slice.byteLength);
          tmp.set(firstBytes);
          tmp.set(slice, firstBytes.byteLength);
          firstBytes = tmp;
        }
      }

      await client.query('SELECT lo_close($1)', [fd]);
      await client.query('COMMIT');

      return {
        size,
        sha256: hasher.hex(),
        mimetype: await getMimeFromBuffer(firstBytes),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async delete(id: string): Promise<boolean> {
    return await this.locks.withLocks([id], () => this.remove(id));
  }

  /** Removes the object of `id`, its row and its note; false when there was none. */
  private async remove(id: string): Promise<boolean> {
    const client = await this.config.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `SELECT loid FROM ${this.lobTable} WHERE node_id = $1`,
        [id],
      );
      if (row.rows.length === 0) {
        await client.query('COMMIT');
        return false;
      }
      await client.query('SELECT lo_unlink($1)', [row.rows[0].loid]);
      await client.query(
        `WITH noted AS (DELETE FROM ${this.unrecordedTable} WHERE node_id = $1) DELETE FROM ${this.lobTable} WHERE node_id = $1`,
        [id],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async list(_id?: string): Promise<AsyncIterable<string>> {
    const client = await this.config.pool.connect();
    try {
      const result = await client.query(
        `SELECT node_id FROM ${this.lobTable} ORDER BY node_id`,
      );
      const ids = result.rows.map((r: { node_id: string }) => r.node_id);
      return (async function* () {
        for (const id of ids) {
          yield id;
        }
      })();
    } finally {
      client.release();
    }
  }

  async count(_id?: string): Promise<number> {
    const client = await this.config.pool.connect();
    try {
      const result = await client.query(
        `SELECT COUNT(*)::int AS count FROM ${this.lobTable}`,
      );
      return result.rows[0].count;
    } finally {
      client.release();
    }
  }
}
