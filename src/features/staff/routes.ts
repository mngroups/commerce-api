import { envelopeSchema } from "@mono/server-kit";
import type { FastifyReply } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { shopCallerOf } from "../../auth-context.js";
import { PERMISSIONS } from "../../permissions.js";
import {
  addedStaffSchema,
  addStaffBodySchema,
  removedStaffSchema,
  staffListSchema,
  staffMemberSchema,
  staffParamsSchema,
  staffPasswordSchema,
  staffRoleListSchema,
  staffRolesBodySchema,
} from "./schema.js";
import type { StaffService } from "./service.js";

/** For answers that carry a password. */
const noStore = (reply: FastifyReply) => reply.header("cache-control", "no-store");

export const staffRoutes: FastifyPluginAsyncZod<{ service: StaffService }> = async (
  app,
  { service }
) => {
  const manage = { preHandler: app.requirePermission(PERMISSIONS.staffManage) };
  const params = staffParamsSchema;
  const member = { 200: envelopeSchema(staffMemberSchema) };

  app.get(
    "/v1/shop/staff",
    { ...manage, schema: { response: { 200: envelopeSchema(staffListSchema) } } },
    async (request, reply) => {
      reply.ok(await service.list(shopCallerOf(request.user)));
    }
  );

  app.get(
    "/v1/shop/staff/roles",
    { ...manage, schema: { response: { 200: envelopeSchema(staffRoleListSchema) } } },
    async (request, reply) => {
      reply.ok(await service.roles(shopCallerOf(request.user)));
    }
  );

  app.post(
    "/v1/shop/staff",
    {
      ...manage,
      schema: { body: addStaffBodySchema, response: { 201: envelopeSchema(addedStaffSchema) } },
    },
    async (request, reply) => {
      const added = await service.add(shopCallerOf(request.user), request.body);
      noStore(reply).ok(added, { code: 201, message: "Staf ditambahkan" });
    }
  );

  app.put(
    "/v1/shop/staff/:userId/roles",
    { ...manage, schema: { params, body: staffRolesBodySchema, response: member } },
    async (request, reply) => {
      const { userId } = request.params;
      reply.ok(await service.setRoles(shopCallerOf(request.user), userId, request.body.role_ids), {
        message: "Peran staf disimpan",
      });
    }
  );

  app.post(
    "/v1/shop/staff/:userId/activate",
    { ...manage, schema: { params, response: member } },
    async (request, reply) => {
      reply.ok(await service.setActive(shopCallerOf(request.user), request.params.userId, true), {
        message: "Akses staf diaktifkan",
      });
    }
  );

  app.post(
    "/v1/shop/staff/:userId/deactivate",
    { ...manage, schema: { params, response: member } },
    async (request, reply) => {
      reply.ok(await service.setActive(shopCallerOf(request.user), request.params.userId, false), {
        message: "Akses staf dinonaktifkan",
      });
    }
  );

  app.post(
    "/v1/shop/staff/:userId/remove",
    { ...manage, schema: { params, response: { 200: envelopeSchema(removedStaffSchema) } } },
    async (request, reply) => {
      reply.ok(await service.remove(shopCallerOf(request.user), request.params.userId), {
        message: "Staf dikeluarkan",
      });
    }
  );

  app.post(
    "/v1/shop/staff/:userId/reset-password",
    { ...manage, schema: { params, response: { 200: envelopeSchema(staffPasswordSchema) } } },
    async (request, reply) => {
      const answer = await service.resetPassword(shopCallerOf(request.user), request.params.userId);
      noStore(reply).ok(answer, { message: "Password sementara dibuat" });
    }
  );
};
