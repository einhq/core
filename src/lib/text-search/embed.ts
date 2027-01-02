/**
 * Texts kept to be found by what they mean: as vectors, by the command the setting `CFG_TEXT_EMBEDDER`
 * names, each an `embedding` node. Two models' vectors are not comparable and a type's dimension is fixed when it is
 * first written, so there is an embedding type for each owner (a module, say) and model.
 */
import type { Command } from '../../client/mod.ts';
import type { NodeId } from '../../vfs/node.ts';
import type { NodeTreeSpec } from '../../vfs/types.ts';
import type { TextEmbedding } from '../api/models.ts';
import { shq } from '../shell-quote/mod.ts';

/** Texts sent to the embedder in one call. */
export const EMBED_BATCH = 16;
/** Seconds a search waits for its query's vector before it is answered without. */
const QUERY_SECONDS = 5;

/**
 * The similarity from which a text is taken to be about what was asked. It is bge-m3's, the model `ems-text-embed`
 * answers with: under it, fewer than one hit in two is. Another model's scale may want another.
 */
export const MEANING_FLOOR = 0.5;
/** The similarity from which bge-m3's hits are about what was asked nine times in ten. */
export const MEANING_STRICT = 0.66;

/** The text embedder's command, or undefined when none is set. */
export const textEmbedder = (cmd: Command): string | undefined => cmd.env.CFG_TEXT_EMBEDDER?.trim() || undefined;

const NO_EMBEDDER = 'no text embedder is set (CFG_TEXT_EMBEDDER)';

/** The embedder's answer to a line of arguments; an error says why there is none. */
const ask = async (cmd: Command, args: string): Promise<TextEmbedding> => {
  const embedder = textEmbedder(cmd);
  if (!embedder) throw new Error(NO_EMBEDDER);
  const ran = await cmd.execute(`JSON_OUTPUT=1 ${embedder} ${args}`);
  if (ran.code !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `${embedder} failed`);
  let answer: TextEmbedding;
  try {
    answer = JSON.parse(ran.stdout) as TextEmbedding;
  } catch {
    throw new Error(`${embedder} did not answer JSON`);
  }
  if (typeof answer?.model !== 'string' || !Array.isArray(answer.vectors)) throw new Error(`${embedder} answered no vectors`);
  return answer;
};

/** The model the embedder makes vectors by now. */
export const textModel = async (cmd: Command): Promise<string> => (await ask(cmd, '--model')).model;

/** `texts` as vectors, in their order, all by one model. It waits `seconds` at most for each call of the embedder; an error says why there are none. */
export const embedTexts = async (
  cmd: Command,
  texts: readonly string[],
  { role, seconds }: { role: 'query' | 'document'; seconds: number },
): Promise<TextEmbedding> => {
  let model: string | undefined;
  const vectors: number[][] = [];
  for (let at = 0; at < texts.length; at += EMBED_BATCH) {
    const batch = texts.slice(at, at + EMBED_BATCH);
    const answer = await ask(cmd, `--role ${role} --timeout ${seconds} -- ${batch.map(shq).join(' ')}`);
    if (answer.vectors.length !== batch.length || answer.vectors.some((vector) => !Array.isArray(vector) || vector.length === 0)) {
      throw new Error(`the text embedder answered ${answer.vectors.length} vectors for ${batch.length} texts`);
    }
    if (model !== undefined && answer.model !== model) throw new Error(`the text embedder changed its model from ${model} to ${answer.model} while embedding`);
    model = answer.model;
    vectors.push(...answer.vectors);
  }
  return { model: model ?? '', vectors };
};

/** The embedding type of `owner`'s vectors by `model`: both names, the model's shortened with a hash when long. */
export const textVectorType = async (owner: string, model: string): Promise<string> => {
  const name = model.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'model';
  if (name.length <= 32) return `${owner}_${name}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(model)));
  return `${owner}_${name.slice(0, 24)}_${Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 7)}`;
};

/** A text's vector to be kept: the node's name, and what it says beside the vector. */
export type TextVector = { name: string; vector: readonly number[]; attrs?: Record<string, unknown> };

/** Keep vectors of the embedding type `type` in `folder`, where none of their names is taken, each node with `props`. */
export const writeTextVectors = async (
  cmd: Command,
  folder: string,
  type: string,
  vectors: readonly TextVector[],
  props?: NodeTreeSpec['props'],
): Promise<void> => {
  const { vfs } = cmd.sys;
  await vfs.createTree(
    cmd.access,
    folder,
    vectors.map(({ name, vector, attrs }) => ({ type: 'embedding', name, ...(props ? { props } : {}), attrs: { ...attrs, embeddingType: type, capacity: vector.length } })),
  );
  for (const { name, vector } of vectors) {
    const handle = await vfs.open(cmd.access, `${folder}/${name}`, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(JSON.stringify(vector)));
    } finally {
      await handle.close();
    }
  }
};

/** The vectors nearest a query, which are all of the embedding type `type`, or why none could be looked for. */
export type SimilarTexts = { type: string; found: { id: NodeId; similarity: number }[] } | { why: string };

/**
 * Of the vectors `within`, which `owner` keeps, at most `limit` that are near `query`, the nearest first, those under `floor` left out. Texts that are
 * all of one thing, as those of a book are, want a lower one than MEANING_FLOOR: which of them is the nearest says more than how near it is.
 */
export const similarTexts = async (
  cmd: Command,
  query: string,
  { owner, within, limit, floor = MEANING_FLOOR }: { owner: string; within: readonly NodeId[]; limit: number; floor?: number },
): Promise<SimilarTexts> => {
  if (!textEmbedder(cmd)) return { why: NO_EMBEDDER };
  // The query is not embedded either.
  if (within.length === 0) return { why: 'nothing is embedded yet' };
  let asked: TextEmbedding;
  try {
    asked = await embedTexts(cmd, [query], { role: 'query', seconds: QUERY_SECONDS });
  } catch (error) {
    return { why: error instanceof Error ? error.message : String(error) };
  }
  try {
    const type = await textVectorType(owner, asked.model);
    return { type, found: await cmd.sys.vfs.findSimilar(cmd.access, type, new TextEncoder().encode(JSON.stringify(asked.vectors[0])), limit, floor, [...within]) };
  } catch (error) {
    // No vector of this model's type was ever written.
    return { why: `nothing is embedded by ${asked.model} yet (${error instanceof Error ? error.message : String(error)})` };
  }
};
