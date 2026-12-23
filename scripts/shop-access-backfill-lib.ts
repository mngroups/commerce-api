import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { orgWideMembers, shops } from "../src/db/schema/index.js";
import { withSystem } from "../src/db/with-shop.js";
import type { AuthService } from "../src/integrations/auth-service.js";

export const BACKFILL_ACTOR = "backfill";

/**
 * Marks every current member of every org that owns a shop as org-wide, so switching
 * `SHOP_ACCESS_ENFORCED` on takes nobody's access away. Idempotent: members already org-wide
 * are left alone. Returns one line per org and the totals.
 */
export async function backfillOrgWide(
  db: Db,
  auth: Pick<AuthService, "listMembers">
): Promise<{ lines: string[]; added: number; already: number }> {
  // system: the backfill reads every org that owns a shop; each query names the org.
  const orgIds = await withSystem(db, async (tx) =>
    (await tx.selectDistinct({ orgId: shops.orgId }).from(shops)).map((r) => r.orgId).sort()
  );
  const lines: string[] = [];
  let added = 0;
  let already = 0;
  for (const orgId of orgIds) {
    const members = await auth.listMembers(orgId);
    // system: org-wide membership is not RLS-scoped; the query names the org.
    const result = await withSystem(db, async (tx) => {
      const have = new Set(
        (
          await tx
            .select({ userId: orgWideMembers.userId })
            .from(orgWideMembers)
            .where(eq(orgWideMembers.orgId, orgId))
        ).map((r) => r.userId)
      );
      const ids = [...new Set(members.map((m) => m.user_id))];
      const missing = ids.filter((id) => !have.has(id));
      if (missing.length > 0) {
        await tx
          .insert(orgWideMembers)
          .values(missing.map((userId) => ({ orgId, userId, createdBy: BACKFILL_ACTOR })))
          .onConflictDoNothing();
      }
      return { added: missing.length, already: ids.length - missing.length };
    });
    added += result.added;
    already += result.already;
    lines.push(`org ${orgId}: ${result.added} added, ${result.already} already`);
  }
  lines.push(`total: ${added} added, ${already} already, ${orgIds.length} orgs`);
  return { lines, added, already };
}
