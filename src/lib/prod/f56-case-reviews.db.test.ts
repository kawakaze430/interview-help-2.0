import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestClient, resetDatabase } from "@/test/db";
import { caseReviews } from "./f56-case-reviews";

const db = createTestClient();
beforeAll(() => resetDatabase(db));
afterAll(() => db.$disconnect());

it("imports only the owner's active scored cases in one workspace", async () => {
  const actorId = "session-owner";
  const tenantId = "study";
  const data = { tenantId, actorId, payloadHash: "hash", verticalPack: "PM_PRODUCT_SENSE", auditChecksum: "sum",
    payloadJson: {}, resultJson: { selectedCase: { caseId: "PM-01", title: "Conversion" }, rubricScorePct: 41 } };
  await db.prodDomainCaseStudySim.create({ data: { ...data, idempotencyKey: "miss" } });
  expect(await caseReviews(db)).toEqual([]);
  const member = await db.prodTenantMembership.create({ data: { tenantId, actorId, roles: ["member"] } });
  expect(await caseReviews(db)).toEqual([]);
  await db.prodTenantMembership.update({ where: { id: member.id }, data: { roles: ["owner"] } });
  expect(await caseReviews(db)).toMatchObject([{ conceptId: "case:PM-01", scorePct: 41 }]);
  await db.prodDomainCaseStudySim.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
  await db.prodDomainCaseStudySim.create({ data: { ...data, actorId: "peer", idempotencyKey: "peer" } });
  await db.prodDomainCaseStudySim.create({ data: { ...data, tenantId: "elsewhere", idempotencyKey: "other" } });
  expect(await caseReviews(db)).toEqual([]);
  await db.prodTenantMembership.create({ data: { tenantId: "elsewhere", actorId, roles: ["owner"] } });
  expect(await caseReviews(db)).toEqual([]);
});
