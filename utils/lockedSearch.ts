/** Words worth matching on: lower case, three letters or more. */
const words = (text: string): string[] => [...new Set(String(text || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])];

/**
 * Search documents whose fields are locked in the database, so MongoDB can't do it. Best matches
 * first; a word in an earlier field counts for more. Only for sets that are already small, such as
 * one organisation's documents or one person's files.
 */
export const searchLocked = <T>(docs: T[], query: string, fields: ((doc: T) => string | string[] | undefined)[]): T[] => {
  const wanted = words(query);
  if (!wanted.length) return [];
  return docs
    .map(doc => ({
      doc,
      score: fields.reduce((total, field, i) => {
        const text = [field(doc)].flat().join(' ').toLowerCase();
        return total + wanted.filter(w => text.includes(w)).length * (fields.length - i);
      }, 0),
    }))
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(r => r.doc);
};
