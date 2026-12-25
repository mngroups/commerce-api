import { AppError } from "@mono/server-kit";
import type { AuthOrg, AuthService } from "../../integrations/auth-service.js";

export const MESSAGES_PLATFORM_ORGS = {
  unavailable: "Daftar organisasi tidak bisa dimuat",
} as const;

export type PlatformOrgsService = { list(): Promise<{ items: AuthOrg[] }> };

type Options = { log?: { warn: (obj: object, msg: string) => void } };

/** The orgs live in monexa-auth, so there is nothing of ours to store: no repository. */
export function createPlatformOrgsService(
  auth: Pick<AuthService, "listOrgs">,
  { log }: Options = {}
): PlatformOrgsService {
  return {
    async list() {
      try {
        return { items: await auth.listOrgs() };
      } catch (err) {
        log?.warn({ err }, "platform orgs: no auth");
        throw new AppError(503, MESSAGES_PLATFORM_ORGS.unavailable);
      }
    },
  };
}
