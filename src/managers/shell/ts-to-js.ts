import * as nodeModule from 'node:module';
import { decodeBase64, encodeBase64 } from '@std/encoding/base64';

/** Deno has this function and its types do not. */
const { stripTypeScriptTypes } = nodeModule as unknown as {
  stripTypeScriptTypes: (source: string, options: { mode: 'strip' | 'transform'; sourceMap?: boolean }) => string;
};

const SOURCE_MAP = '\n//# sourceMappingURL=data:application/json;base64,';

/** Whether `js`, which the transform made, still has a decorator: the parser of the `strip` mode refuses one anywhere. */
const hasDecorator = (js: string): boolean => {
  if (!js.includes('@')) return false;
  try {
    stripTypeScriptTypes(js, { mode: 'strip' });
    return false;
  } catch {
    return true;
  }
};

/**
 * TypeScript as the JavaScript Deno would make of it, with a source map that keeps the lines and columns of stack
 * traces. `path` names the source in the map.
 *
 * Undefined for what only Deno can finish: source that does not parse, whose error Deno reports with the place it is
 * in, and decorators, which the transform leaves as they are and V8 does not run.
 */
export const tsToJs = (source: string, path: string): string | undefined => {
  let js: string;
  try {
    js = stripTypeScriptTypes(source, { mode: 'transform', sourceMap: true });
  } catch {
    return undefined;
  }

  const at = js.lastIndexOf(SOURCE_MAP);
  const code = js.slice(0, at);
  if (hasDecorator(code)) return undefined;

  // Deno's databases keep a row for every module, with the map in it, so the map is kept small: the whole source, which
  // it carries as well, is dropped. The statement after it keeps it out of the dependency cache, which takes a map
  // only from a module's last comment; the V8 code cache, which `deno test` does not write, has it still.
  const { mappings } = JSON.parse(new TextDecoder().decode(decodeBase64(js.slice(at + SOURCE_MAP.length).trimEnd())));
  return `${code}${SOURCE_MAP}${encodeBase64(JSON.stringify({ version: 3, sources: [path], names: [], mappings }))}\n;`;
};
