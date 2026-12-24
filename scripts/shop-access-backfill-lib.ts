import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { orgWideMembers, shopAccess, shops } from "../src/db/schema/index.js";
import { withSystem } from "../src/db/with-shop.js";
import { type AuthService, AuthServiceError } from "../src/integrations/auth-service.js";

export const BACKFILL_ACTOR = "backfill";

/**
 * Marks every current member of every org that owns a shop as org-wide, so switching
 * `SHOP_ACCESS_ENFORCED` on takes nobody's access away. Idempotent: members already org-wide
 * are left alone. A member holding any `shop_access` row in the org was restricted on purpose
 * (e.g. a client owner) and stays restricted. An org auth answers 404 for (seed/demo orgs) is
 * skipped; any other auth error aborts. Returns one line per org and the totals.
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
    let members: Awaited<ReturnType<AuthService["listMembers"]>>;
    try {
      members = await auth.listMembers(orgId);
    } catch (err) {
      if (err instanceof AuthServiceError && err.status === 404) {
        lines.push(`org ${orgId}: skipped (unknown to auth)`);
        continue;
      }
      throw err;
    }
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
      const restricted = new Set(
        (
          await tx
            .selectDistinct({ userId: shopAccess.userId })
            .from(shopAccess)
            .where(eq(shopAccess.orgId, orgId))
        ).map((r) => r.userId)
      );
      const all = [...new Set(members.map((m) => m.user_id))];
      const ids = all.filter((id) => !restricted.has(id) || have.has(id));
      const missing = ids.filter((id) => !have.has(id));
      if (missing.length > 0) {
        await tx
          .insert(orgWideMembers)
          .values(missing.map((userId) => ({ orgId, userId, createdBy: BACKFILL_ACTOR })))
          .onConflictDoNothing();
      }
      return {
        added: missing.length,
        already: ids.length - missing.length,
        restricted: all.length - ids.length,
      };
    });
    added += result.added;
    already += result.already;
    const kept = result.restricted > 0 ? `, ${result.restricted} restricted` : "";
    lines.push(`org ${orgId}: ${result.added} added, ${result.already} already${kept}`);
  }
  lines.push(`total: ${added} added, ${already} already, ${orgIds.length} orgs`);
  return { lines, added, already };
}
