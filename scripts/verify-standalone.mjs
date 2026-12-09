import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const git = (args) => execFileSync("git", args, { encoding: "utf8" });
const entries = git(["ls-files", "--stage", "-z"]).split("\0").filter(Boolean);
const forbiddenRoot = new RegExp(["/work" + "space/", "/t" + "mp/"].join("|"));
const upstreamApi = new RegExp("api\\.dossier\\.aien\\.me", "i");
const errors = [];
for (const entry of entries) {
  const tab = entry.indexOf("\t");
  const path = entry.slice(tab + 1);
  if (entry.startsWith("160000 ") || path.split("/").includes(".gitmodules")) {
    errors.push(`Nested Git repository: ${path}`);
    continue;
  }
  const contents = readFileSync(path);
  if (contents.subarray(0, 128).toString().startsWith("version https://git-lfs.github.com/spec/v1")) {
    errors.push(`Unresolved Git LFS pointer: ${path}`);
  }
  if (contents.includes(0)) continue;
  if (forbiddenRoot.test(contents)) errors.push(`Machine-specific path: ${path}`);
  if (path.startsWith("src/") && upstreamApi.test(contents)) {
    errors.push(`Upstream API reference: ${path}`);
  }
}
for (const path of ["vendor/dossier-portals/LICENSE", "vendor/dossier-portals/portals/jsearch/portal.json", "vendor/MANIFEST.md"]) {
  if (!existsSync(path)) errors.push(`Missing vendored catalog file: ${path}`);
}
if (errors.length) throw new Error(errors.join("\n"));
console.log(`Verified ${entries.length} tracked files.`);
