import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { parsePortalConfig } from "./format";

const metadataSchema = z.object({ access: z.string(), builtIn: z.boolean().default(false) });

async function loadSnapshot() {
  const directory = join(process.cwd(), "vendor", "dossier-portals", "portals");
  const folders = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const portals = await Promise.all(folders.map(async (folder) => {
    const [definition, metadata] = await Promise.all([
      readFile(join(directory, folder, "portal.json"), "utf8"),
      readFile(join(directory, folder, "catalog.json"), "utf8"),
    ]);
    const parsed = parsePortalConfig(JSON.parse(definition));
    if (!parsed.ok) throw new Error(`Invalid bundled portal ${folder}: ${parsed.problems.join(", ")}`);
    const config = parsed.config;
    const { id, version, name, description, countries, kinds, termsUrl } = config;
    return {
      id, version, name, description, countries, kinds, termsUrl,
      ...metadataSchema.parse(JSON.parse(metadata)),
      needsKey: config.fields.some((field) => field.type === "secret"),
      config,
    };
  }));
  const digest = createHash("sha256").update(JSON.stringify(portals)).digest("hex");
  return { portals, withdrawn: [], etag: `local:${digest}` };
}

let snapshot: ReturnType<typeof loadSnapshot> | undefined;

/** The bundled snapshot is immutable for the lifetime of the server. */
export function readLocalCatalog() {
  snapshot ??= loadSnapshot().catch((error: unknown) => {
    snapshot = undefined;
    throw error;
  });
  return snapshot;
}
