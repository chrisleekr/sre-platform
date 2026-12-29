// Merges stored facts that restate one another. Dry run unless --apply is passed.
// Usage: APP_DATABASE_URL=<app_user url> bun scripts/merge-duplicate-facts.ts [--apply]
import { and, cosineDistance, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { makeDb } from '../packages/db/src/client';
import { appUrl } from '../packages/db/src/env';
import {
  CONFIRMED_BASIS,
  identifierTokens,
  restatesFact,
} from '../packages/db/src/knowledge-fact-match';
import { withTenant } from '../packages/db/src/rls';
import { assertRuntimeRoleScoped } from '../packages/db/src/runtime-role';
import { knowledgeChunks, tenants } from '../packages/db/src/schema';

const apply = process.argv.includes('--apply');
const handle = makeDb(appUrl());
let total = 0;
let newer = 0;

const preview = (row: { title: string | null; content: string }) =>
  `"${row.title}": ${row.content.slice(0, 120).replaceAll('\n', ' ')}`;

try {
  // A superuser bypasses row-level security, which would let facts merge across tenants.
  await assertRuntimeRoleScoped(handle, { enforce: true });
  for (const { id: tenantId } of await handle.db.select({ id: tenants.id }).from(tenants)) {
    total += await withTenant(handle.db, tenantId, async (tx) => {
      // Same lock as recordLearning, so no fact changes between the read and the delete.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`learning:${tenantId}`}, 0))`,
      );
      const facts = await tx
        .select()
        .from(knowledgeChunks)
        .where(eq(knowledgeChunks.category, 'fact'))
        .orderBy(desc(knowledgeChunks.updatedAt));
      // Keepers with the most identifiers go first; the stable sort leaves the newest first on a tie.
      facts.sort((a, b) => identifierTokens(b.content).size - identifierTokens(a.content).size);
      const merged = new Set<string>();
      for (const kept of facts) {
        if (merged.has(kept.id)) continue;
        const distance = cosineDistance(knowledgeChunks.embedding, kept.embedding);
        const near = await tx
          // No ORDER BY: an HNSW index scan would cap the candidates and miss duplicates.
          .select()
          .from(knowledgeChunks)
          .where(
            and(
              eq(knowledgeChunks.category, 'fact'),
              ne(knowledgeChunks.id, kept.id),
              sql`${distance} <= 0.1`,
            ),
          );
        const keptText = `${kept.title}: ${kept.content}`;
        const restated = near.filter(
          (other) =>
            !merged.has(other.id) &&
            // A guess must not absorb, and so delete, a confirmed fact.
            (CONFIRMED_BASIS.test(kept.content) || !CONFIRMED_BASIS.test(other.content)) &&
            restatesFact(other.content, keptText) &&
            // The subject is often named only in the topic.
            restatesFact(`${other.title}: ${other.content}`, keptText),
        );
        // A newer row that says less may be a correction in words, which tokens cannot tell
        // from a restatement, so it is left for a person.
        const duplicates = restated.filter((other) => other.updatedAt <= kept.updatedAt);
        for (const other of restated)
          if (other.updatedAt > kept.updatedAt) {
            newer += 1;
            console.log(`tenant ${tenantId}: left, newer than ${preview(kept)}`);
            console.log(`  newer ${preview(other)}`);
          }
        if (duplicates.length === 0) continue;
        for (const other of duplicates) merged.add(other.id);
        console.log(`tenant ${tenantId}: keep ${preview(kept)}`);
        for (const other of duplicates) console.log(`  merge ${preview(other)}`);
        if (!apply) continue;
        const rows = [kept, ...duplicates];
        const occurrenceCount = rows.reduce((sum, row) => sum + row.occurrenceCount, 0);
        const sourceIncidentIds = [
          ...new Set(rows.flatMap((row) => row.sourceIncidentIds as string[])),
        ];
        await tx
          .update(knowledgeChunks)
          .set({ occurrenceCount, sourceIncidentIds })
          .where(eq(knowledgeChunks.id, kept.id));
        await tx.delete(knowledgeChunks).where(
          inArray(
            knowledgeChunks.id,
            duplicates.map((other) => other.id),
          ),
        );
      }
      return merged.size;
    });
  }
  console.log(`${total} duplicate facts ${apply ? 'merged' : 'would merge (dry run)'}`);
  console.log(`${newer} newer, shorter restatements left for review`);
} finally {
  await handle.close();
}
