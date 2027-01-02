/** Search of a module's own texts by their words and by what they mean: cut, counted, embedded, ranked, and the rankings merged. */
export {
  EMBED_BATCH,
  embedTexts,
  MEANING_FLOOR,
  MEANING_STRICT,
  type SimilarTexts,
  similarTexts,
  textEmbedder,
  textModel,
  type TextVector,
  textVectorType,
  writeTextVectors,
} from './embed.ts';
export { type CountedText, countText, cutText, mergeRankings, plainText, rankByWords, snippetOf, tellingWords } from './words.ts';
