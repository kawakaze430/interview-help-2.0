import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import * as recoveryLongCollection from "@/app/api/v2/interview_help_2_0/failed-interview-root-cause-autopsy/route";
import * as recoveryLongItem from "@/app/api/v2/interview_help_2_0/failed-interview-root-cause-autopsy/[id]/route";
import * as recoveryLongStream from "@/app/api/v2/interview_help_2_0/failed-interview-root-cause-autopsy/[id]/stream/route";
import * as recoveryShortCollection from "@/app/api/v2/prod/rejection-autopsy/route";
import * as recoveryShortItem from "@/app/api/v2/prod/rejection-autopsy/[id]/route";
import * as recoveryShortStream from "@/app/api/v2/prod/rejection-autopsy/[id]/stream/route";
import * as reviewLongCollection from "@/app/api/v2/interview_help_2_0/spaced-repetition-weak-spot-scheduler/route";
import * as reviewLongItem from "@/app/api/v2/interview_help_2_0/spaced-repetition-weak-spot-scheduler/[id]/route";
import * as reviewLongStream from "@/app/api/v2/interview_help_2_0/spaced-repetition-weak-spot-scheduler/[id]/stream/route";
import * as reviewShortCollection from "@/app/api/v2/prod/weak-spot-scheduler/route";
import * as reviewShortItem from "@/app/api/v2/prod/weak-spot-scheduler/[id]/route";
import * as reviewShortStream from "@/app/api/v2/prod/weak-spot-scheduler/[id]/stream/route";
import * as plannerLongCollection from "@/app/api/v2/interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner/route";
import * as plannerLongItem from "@/app/api/v2/interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner/[id]/route";
import * as plannerLongStream from "@/app/api/v2/interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner/[id]/stream/route";
import * as plannerShortCollection from "@/app/api/v2/prod/adaptive-prep-planner/route";
import * as plannerShortItem from "@/app/api/v2/prod/adaptive-prep-planner/[id]/route";
import * as plannerShortStream from "@/app/api/v2/prod/adaptive-prep-planner/[id]/stream/route";

vi.mock("@/lib/auth/session", () => ({ getSession: async () => null }));

// Exercise the public route exports as well as the database-level handler tests.
const paths = [
  ["/api/v2/interview_help_2_0/failed-interview-root-cause-autopsy", recoveryLongCollection, recoveryLongItem, recoveryLongStream],
  ["/api/v2/prod/rejection-autopsy", recoveryShortCollection, recoveryShortItem, recoveryShortStream],
  ["/api/v2/interview_help_2_0/spaced-repetition-weak-spot-scheduler", reviewLongCollection, reviewLongItem, reviewLongStream],
  ["/api/v2/prod/weak-spot-scheduler", reviewShortCollection, reviewShortItem, reviewShortStream],
  ["/api/v2/interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner", plannerLongCollection, plannerLongItem, plannerLongStream],
  ["/api/v2/prod/adaptive-prep-planner", plannerShortCollection, plannerShortItem, plannerShortStream],
] as const;

for (const [path, collection, item, stream] of paths) {
  it("protects the recovery workflow at " + path, async () => {
    const ctx = { params: Promise.resolve({ id: "private" }) };
    const request = (method: string, suffix = "", origin = "https://app.test") =>
      new NextRequest("https://app.test" + path + suffix, {
        method, headers: { host: "app.test", origin },
      });

    const responses = await Promise.all([
      collection.GET(request("GET"), ctx),
      collection.POST(request("POST"), ctx),
      item.GET(request("GET", "/private"), ctx),
      item.PATCH(request("PATCH", "/private"), ctx),
      item.DELETE(request("DELETE", "/private"), ctx),
      stream.GET(request("GET", "/private/stream"), ctx),
    ]);
    for (const response of responses) expect(response.status).toBe(401);
    const foreign = await collection.POST(request("POST", "", "https://elsewhere.test"), ctx);
    expect(foreign.status).toBe(403);
  });
}
