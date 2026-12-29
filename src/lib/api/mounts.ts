/** What `mount` answers with. */

/** `mount`: a mounted filesystem, or with `--saved` one that `/etc/fstab` has and that is not mounted. */
export type MountEntry = {
  /** The mount point. */
  path: string;
  /** `pg`, `filesystem`, `memory`, `command`, `sftp` */
  type: string;
  /** Where the content comes from, for a mount that says so: `user@host:path`. */
  source?: string;
  rw: boolean;
  /** When it was mounted, in ms; absent while it is not. */
  mounted?: number;
  /** With `--saved`: its options in `/etc/fstab`; absent when it is not there. */
  saved?: Record<string, string>;
  /** With `--check`: why what is mounted does not answer; absent when it does. */
  problem?: string;
};
