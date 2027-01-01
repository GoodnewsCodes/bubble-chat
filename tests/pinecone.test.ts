import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: any[] = [];
vi.mock('@pinecone-database/pinecone', () => ({
  Pinecone: class {
    index() { return this; }
    namespace() { return this; }
    async upsert(payload: any) { sent.push(payload); }
    async query() { return { matches: sent.flatMap(p => p.records.map((r: any) => ({ id: r.id, score: 1, metadata: r.metadata }))) }; }
  },
}));

describe('what we send to the search index', () => {
  beforeEach(() => { sent.length = 0; process.env.PINECONE_API_KEY = 'test'; });

  it('holds no readable text, and still gives it back after a search', async () => {
    const { upsertVectors, queryVectors } = await import('../utils/pinecone');
    expect(await upsertVectors([{ id: 'doc1-0', values: [1, 2], metadata: { title: 'Payroll zebra', chunk: 'Salaries rise in giraffe', organizationId: 'org1' } }], 'org-1')).toBe(true);
    const payload = JSON.stringify(sent);
    expect(payload).not.toMatch(/zebra|giraffe/);
    expect(sent[0].records[0].metadata.organizationId).toBe('org1');
    const [hit] = await queryVectors([1, 2], 5, 'org1', 'org-1');
    expect(hit.metadata).toMatchObject({ title: 'Payroll zebra', chunk: 'Salaries rise in giraffe' });
  });
});
