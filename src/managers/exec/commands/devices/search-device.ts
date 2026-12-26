/**
 * search-device — find devices by what they are called.
 *
 * Core's one text provider: `search` asks it as it asks every other `search-*` on `PATH`. Its rows
 * are all in the `name` channel: the label, the name under `/dev`, the maker and model, the serial
 * number.
 */
import type { DeviceAttrs } from '../../../../lib/api/devices.ts';
import type { SearchProviderHit, SearchProviderResponse } from '../../../../lib/api/search.ts';
import { verifyAccess } from '../../../../lib/access/verify-access.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { DEV_PATH, devicePath } from '../../../../lib/paths.ts';
import { NODE_TYPE_DEVICE } from '../../../../vfs/types/device.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

const DEFAULT_LIMIT = 10;

/** The text after a prefix continues the word it ended in. */
const WORD_GOES_ON = /^[\p{L}\p{N}]/u;

/**
 * How well `query` (lower case) names `field`, on the `name` channel's scale: exact 1, a prefix of
 * whole words 0.8, a prefix inside a word 0.7, and elsewhere in it 0.5 to 0.7 by how much of the
 * name it is; 0 for none.
 */
const scoreOf = (query: string, field: string | undefined): number => {
  const value = field?.toLowerCase() ?? '';
  if (!value.includes(query)) return 0;
  if (value === query) return 1;
  if (value.startsWith(query)) return WORD_GOES_ON.test(value.slice(query.length)) ? 0.7 : 0.8;
  return Math.min(0.7, Math.max(0.5, query.length / value.length));
};

/** The score of a device whose names hold every word of the query, though not as it was written: "kitchen plug" of "Kitchen wall plug". */
const SCATTERED_SCORE = 0.5;

export const searchDevice = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['kinds'], string: ['limit', '_'], alias: { l: 'limit' } });
  if (flags.kinds) {
    await cmd.writeLn(JSON.stringify({ kinds: [NODE_TYPE_DEVICE] }));
    return 0;
  }
  const query = flags._.join(' ').trim().toLowerCase();
  if (!query) {
    await cmd.writeError('search-device: missing search query\n');
    return 1;
  }
  const words = query.split(/\s+/);
  const limit = Math.max(parseInt(flags.limit ?? '', 10) || DEFAULT_LIMIT, 1);

  const hits: SearchProviderHit[] = [];
  const children = await cmd.sys.vfs.children<DeviceAttrs>(cmd.access, DEV_PATH, { types: [NODE_TYPE_DEVICE] });
  for (const { name, node } of children) {
    if (!verifyAccess(cmd.access, node.props, 'r')) continue;
    const { label, manufacturer, model, serial } = node.attrs;
    const made = [manufacturer, model].filter(Boolean).join(' ');
    const fields = [label, name, made, model, serial];
    const all = fields.filter(Boolean).join('\n').toLowerCase();
    const score = Math.max(...fields.map((field) => scoreOf(query, field)), words.every((word) => all.includes(word)) ? SCATTERED_SCORE : 0);
    if (score > 0) {
      hits.push({ path: devicePath(name), type: NODE_TYPE_DEVICE, id: node.id, name: label || name, ...(made ? { description: made } : {}), channel: 'name', score });
    }
  }

  const results = hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
  if (cmd.json) await cmd.writeJSON({ results, ...(hits.length > limit ? { truncated: true } : {}) } satisfies SearchProviderResponse);
  else if (results.length === 0) await cmd.writeLn('No matches found.');
  else for (const hit of results) await cmd.writeLn(`${(hit.score * 100).toFixed(1)}% ${hit.name}  ${hit.path}`);
  return 0;
};

searchDevice.spec = {
  name: 'search-device',
  effect: 'read' as const,
  description: 'Search devices by label, name, make, model or serial number',
  args: [{ name: 'query', type: 'string' as const, variadic: true, description: 'the words to look for' }],
  flags: [
    { name: 'kinds', type: 'bool' as const, description: 'print the content kinds this provider can return, and exit' },
    { name: 'limit', type: 'number' as const, description: `at most this many (default ${DEFAULT_LIMIT})` },
  ],
  examples: ["search-device 'hall plug'"],
  returns: 'SearchProviderResponse: the matching devices you may see, best first',
};
