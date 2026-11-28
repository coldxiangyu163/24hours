import type { AdapterModelOption } from '@24hours/shared';

function tokenScore(field: string, token: string): number {
  if (field === token) return 4;
  if (field.startsWith(token)) return 3 + token.length / field.length;
  const offset = field.indexOf(token);
  if (offset >= 0) return 2 + 1 / (1 + offset);

  let start = -1;
  let cursor = 0;
  for (const character of token) {
    const index = field.indexOf(character, cursor);
    if (index === -1) return 0;
    if (start === -1) start = index;
    cursor = index + character.length;
  }
  return 1 + token.length / (cursor - start);
}

/** Every token must match a field. The CLI's own order is useful before a search. */
export function rankModelOptions(
  models: readonly AdapterModelOption[],
  query: string,
): readonly AdapterModelOption[] {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!phrase) return models;
  const tokens = phrase.split(' ');
  const ranked = [];
  for (const model of models) {
    const fields = [model.id.toLowerCase(), model.label.toLowerCase()];
    if (model.provider) fields.push(model.provider.toLowerCase());
    let score = 0;
    for (const token of tokens) {
      let best = 0;
      for (const field of fields) best = Math.max(best, tokenScore(field, token));
      if (best === 0) {
        score = 0;
        break;
      }
      score += best;
    }
    if (score > 0) {
      let phraseRank = 0;
      if (fields.includes(phrase)) phraseRank = 2;
      else if (fields.some((field) => field.startsWith(phrase))) phraseRank = 1;
      ranked.push({ model, phraseRank, score });
    }
  }
  ranked.sort((a, b) => {
    const difference = b.phraseRank - a.phraseRank || b.score - a.score;
    if (difference !== 0) return difference;
    if (a.model.id === b.model.id) return 0;
    return a.model.id < b.model.id ? -1 : 1;
  });
  return ranked.map(({ model }) => model);
}
