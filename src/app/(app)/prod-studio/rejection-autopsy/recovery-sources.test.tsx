import { beforeEach, expect, it, vi } from "vitest";
import PlannerPage from "../adaptive-prep-planner/page";
import RecoveryPage from "./page";

const source = vi.hoisted(() => ({
  session: vi.fn(),
  applications: vi.fn(),
  interviews: vi.fn(),
  memberships: vi.fn(),
  gaps: vi.fn(),
  schedules: vi.fn(),
}));
vi.mock("@/lib/auth/session", () => ({ verifySession: source.session }));
vi.mock("@/lib/time-zone", () => ({ userTimeZone: async () => "Asia/Kolkata" }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    application: { findMany: source.applications },
    interview: { findMany: source.interviews },
    prodTenantMembership: { findMany: source.memberships },
    knownGap: { findMany: source.gaps },
    prodWeakSpotSchedule: { findMany: source.schedules },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  source.session.mockResolvedValue({ persistent: false });
  source.interviews.mockResolvedValue([]);
  source.gaps.mockResolvedValue([]);
  source.memberships.mockResolvedValue([]);
  source.schedules.mockResolvedValue([]);
});

it("does not read either source after a failed session check", async () => {
  source.session.mockRejectedValue(new Error("Sign in"));
  await expect(RecoveryPage()).rejects.toThrow("Sign in");
  await expect(PlannerPage()).rejects.toThrow("Sign in");
  for (const read of [source.applications, source.interviews, source.gaps, source.memberships, source.schedules]) {
    expect(read).not.toHaveBeenCalled();
  }
});

it("loads only rejected applications and bounds individual debrief notes before rendering", async () => {
  const notes = Array.from({ length: 25 }, (_, i) => "Round note " + i);
  source.applications.mockResolvedValue([{
    id: "case-1", company: "Birch", role: "Engineer", interviews: [
      { notes: "  \nOk\n" + "a".repeat(1250) }, { notes: notes.join("\n") },
    ],
  }]);
  const page = await RecoveryPage();
  expect(source.applications).toHaveBeenCalledWith(expect.objectContaining({
    where: { status: "REJECTED", archivedAt: null, awaitingReview: false },
    take: 30,
  }));
  expect(page.props).toMatchObject({ sources: [{
    id: "case-1", company: "Birch", label: "Birch · Engineer", notes: ["a".repeat(1000), ...notes.slice(0, 19)],
  }] });
});

it("imports distinct due and requeued drills from just the active owner and respects the calendar zone", async () => {
  const nextReviewAt = "2099-03-20T00:00:00.000Z";
  source.interviews.mockResolvedValue([{ at: new Date("2032-03-05T20:00:00Z") }, { at: null }]);
  source.gaps.mockResolvedValue([{ requirement: "Latency" }, { requirement: "Mentoring" }]);
  source.memberships.mockResolvedValue([{ tenantId: "team", roles: ["owner"] }]);
  source.schedules.mockResolvedValue([
    { resultJson: { scheduledDrills: [{ title: "Broken" }] } },
    { resultJson: { scheduledDrills: [
      { title: "Latency", autoRequeued: true, nextReviewAt },
      { title: "Metrics", autoRequeued: false, nextReviewAt: "2020-02-10T10:00:00.000Z" },
      { title: "Not due", autoRequeued: false, nextReviewAt },
    ] } },
  ]);
  const page = await PlannerPage();
  expect(source.schedules).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: "team", actorId: "session-owner", deletedAt: null },
  }));
  expect(page.props).toMatchObject({ occupied: ["2032-03-06"], topics: ["Latency", "Metrics", "Mentoring"] });
});

it("does not consult another workspace when ownership is missing or ambiguous", async () => {
  const owner = { tenantId: "one", roles: ["owner"] };
  for (const records of [[], [{ ...owner, roles: ["member"] }], [owner, { ...owner, tenantId: "two" }]]) {
    source.memberships.mockResolvedValue(records);
    expect((await PlannerPage()).props).toMatchObject({ topics: [] });
  }
  expect(source.schedules).not.toHaveBeenCalled();
});
