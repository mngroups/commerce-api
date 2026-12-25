import { z } from "zod";
import { authOrgSchema } from "../../integrations/auth-service.js";

export const platformOrgListSchema = z.object({ items: z.array(authOrgSchema) });
