/** What the commands that reach other machines answer with. */

/** `ssh-keygen -l`: a key's fingerprint. */
export type SshKeyFingerprint = {
  bits: number;
  /** `SHA256:…` */
  fingerprint: string;
  comment: string;
  /** `ED25519`, `ECDSA`, `RSA` */
  type: string;
};

/** `ssh-keygen`: the key pair it made. */
export type SshKeyPairCreated = {
  ok: true;
  path: string;
  publicKeyPath: string;
  fingerprint: string;
};

/** `ssh-keyscan`: the host key a server shows. */
export type SshHostKey = {
  host: string;
  port: number;
  /** `ED25519`, `ECDSA`, `RSA` */
  type: string;
  /** `SHA256:…` */
  fingerprint: string;
  /** The key as a line of `known_hosts`. */
  line: string;
  /** Set when the server has only SHA-1 algorithms, so that what connects to it has to offer them. */
  legacy?: true;
};

/** `sftp-ls`: a folder of another machine. */
export type SftpListing = {
  /** The folder's absolute path there. */
  path: string;
  entries: SftpEntry[];
};

export type SftpEntry = {
  name: string;
  /** Of a link, what it leads to; `link` when that is not there. */
  type: 'directory' | 'file' | 'link' | 'other';
  /** In bytes, of a file. */
  size?: number;
};

/** `ssh-copy-id`: how many keys it added (0 when the key was already there). */
export type SshCopyIdResult = {
  ok: true;
  added: number;
};
