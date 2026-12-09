import { readFileSync, writeFileSync } from "node:fs";

import { parsePortalConfig } from "./format";

const BUILT_INS = ["jsearch", "adzuna", "freehire", "arbeitsagentur"];

function snapshot() {
  for (const folder of BUILT_INS) {
    const text = readFileSync(`vendor/dossier-portals/portals/${folder}/portal.json`, "utf8");
    const parsed = parsePortalConfig(JSON.parse(text));
    if (!parsed.ok) throw new Error(`${folder}: ${parsed.problems.join("; ")}`);
    writeFileSync(`src/lib/portals/built-in/${folder}.json`, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    console.log(`${parsed.config.name} ${parsed.config.version}`);
  }
}

snapshot();
