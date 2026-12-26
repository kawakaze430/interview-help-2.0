import { expect, it } from "vitest";
import { studioPath, studioPaths, hasStudioToken } from "./paths";

it("routes the 160 published collection paths and their valid descendants into 80 scopes", () => {
  expect(new Set(studioPaths.flat()).size).toBe(160);
  studioPaths.forEach((pair, index) => {
    for (const slug of pair) {
      const url = "/api/v2/" + slug;
      const feature = "R06-F" + String(index + 1).padStart(2, "0");
      expect(studioPath(url)?.feature).toBe(feature);
      expect(studioPath(url + "/rec-1/stream")).toEqual({ feature, resourceId: "rec-1", stream: true });
      expect(studioPath(url + "/a/b")).toBeNull();
    }
  });
  expect(studioPath("/api/v2/prod/unknown")).toBeNull();
  expect(studioPath("/api/studio/keys")).toBeNull();
  expect(hasStudioToken(new Headers({ "x-tenant-id": "a" }))).toBe(false);
  expect(hasStudioToken(new Headers({ "x-api-key": "a" }))).toBe(true);
  expect(hasStudioToken(new Headers({ authorization: "Bearer token" }))).toBe(true);
});
