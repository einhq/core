/**
 * Settings that were saved under another name, each as its former name and the one it has now.
 * `config publish` moves what `/etc/config` and every home's `.config` hold under a former name to
 * the new one at boot, so a renamed setting keeps the value an installation chose (EIN-2048).
 */
export const RENAMED_SETTINGS: readonly (readonly [from: string, to: string])[] = [
  ['CFG_DEFAULT_SHARE_MODE', 'CFG_DEFAULT_ACCESS_MODE'],
  ['CFG_DEFAULT_SHARE_OWNER', 'CFG_DEFAULT_ACCESS_OWNER'],
  ['CFG_DEFAULT_SHARE_GROUP', 'CFG_DEFAULT_ACCESS_GROUP'],
  ['CFG_USER_DEFAULT_SHARE', 'CFG_USER_DEFAULT_ACCESS'],
];
