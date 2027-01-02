# File Registry

Binary file storage on the local filesystem, on an SFTP server, and in memory.

## Backends

### DiskFileRegistry

Stores files on the local filesystem using bucketed storage:

```
{rootPath}/{id[-2:]}/{id}
```

IDs starting with `/` are treated as absolute paths relative to the root.

- `stat()` returns size, timestamps, permissions, and absolute path
- `statX()` additionally computes SHA-256 hash and detects MIME type
- Empty bucket directories are cleaned up on delete
- `touch()` keeps a bucketed file's write bits in step with its `frozen` attr: cleared while it is
  set (0644 → 0444), the owner's given back once it is lifted. A symlink is left as it is.

- `replace()` writes bytes or a stream to a temporary file and renames it over the file, keeping mode
  and owner, so a reader, a stream that breaks off or a stop part-way finds the old content or the new.
  A bucketed file's temporary file is in `{rootPath}/.ein-replacing`, any other's is beside the file.
  A file with other hard links, or in a folder EiN may not write in, has the content copied into it
  from `.ein-replacing`, where a note names the file until the copy is done; `open()` and `stat()`
  wait for it. The file is made as long as the content first, so a full disk is an error with the old
  content whole. A copy that fails after that leaves a part, and its content for `init()`, until the
  file is written, replaced or deleted.
- `replace()` of a bucketed file notes in `.ein-replacing`, before the content is in place, that it is new, and
  returns what removes that note, for the caller to call once the content is recorded. It costs two more
  syncs of the disk.
- `link()` gives an id that has no file yet the file at a path as a further name, where both are on one filesystem.
- A handle's `sync()` has the disk itself take the content, the file's name and its bucket's (`disk-sync.ts`),
  off the event loop; after `replace()`, which syncs the content, `syncName()` does so for the names. An
  upload is answered after that. `syncMade()` does both for many closed files at once, and for the names alone
  of a mounted folder's folders and softlinks: a move between two stores removes its source after that.
  Closing a new file does not sync it, and none of them does anything in a registry told that its content may
  be lost (`mayBeLost`, the volatile tier's).
- `noteWrite()` notes a bucketed file that is about to be opened for writing in the same way, by an empty file
  in `.ein-replacing` whose name says which. It is not synced and costs some 0.1 ms.
- `init()` finishes the copies a stop or an error cut short, and removes what else a stop left. `finished()`
  tells the ids of those files and of the ones whose note `replace()` or `noteWrite()` left. The notes stay, and every
  `init()` tells the ids again, until `settleFinished()` says that the new content is recorded. A mounted folder's registry (`storePath`) keeps its content and notes in the store's folder,
  and leaves both to the store's `init()`.

### SftpFileRegistry

Files on an SFTP server, for an `sftp` mount, named by their path within it.

- `replace()` writes a temporary file beside the file and renames it over the file with OpenSSH's
  `posix-rename`. On a server without it, and for a file in a folder the user may not write in or whose
  owner the user may not give a file to, it writes in place.

### MemoryFileRegistry

Stores files in a `Map<string, Uint8Array>`. Useful for testing.

- Does not track creation/modification times
- `statX()` computes SHA-256 and MIME from the in-memory buffer

## Usage

```typescript
const registry = new DiskFileRegistry({ rootPath: './files' });
await registry.init(); // creates root directory

// Write a file
const w = await registry.open('abc123', {}, 'w');
await w.write(new TextEncoder().encode('content'));
await w.close();

// Read it back
const r = await registry.open('abc123', {}, 'r');
const data = await r.read(4096);
await r.close();

// Extended stats
const info = await registry.statX('abc123');
// { size, mtime, birthtime, path, mimetype, sha256 }
```

## Configuration

### DiskFileRegistry

| Option      | Type           | Description                                                                         |
| ----------- | -------------- | ----------------------------------------------------------------------------------- |
| `rootPath`  | string         | Base directory for file storage                                                     |
| `storePath` | string or null | For a mounted folder: the root of the store EiN runs on, null without one on a disk |
