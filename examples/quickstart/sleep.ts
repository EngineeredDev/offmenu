// Put a quickstart app to sleep, or remove its sleep record (docs/quickstart.md, "Sleep and wake").
//   mise exec -- node examples/quickstart/sleep.ts notes            write the record
//   mise exec -- node examples/quickstart/sleep.ts notes --clear    remove it
// Then run `offmenu publish`: the next publish hands the app's replica count to the sleep controller.
// Local profile only: it writes through the port-forward to the S3 server, as `offmenu` does.
import { parseArgs } from "node:util";

import { loadConfig } from "../../config/load.ts";
import { deleteRecord, readSleepRecords, writeSleepRecord } from "../../infra/scripts/reaper-records.ts";
import { storageGcloudFor, withStorageForward } from "../../infra/scripts/storage-local.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { clear: { type: "boolean" } }, strict: true });
const [app] = positionals;
if (positionals.length !== 1) {
  console.error("usage: node examples/quickstart/sleep.ts <app> [--clear]");
  process.exit(2);
}
const config = loadConfig();
if (config.profile !== "local") {
  console.error("this helper is for the local profile: export OFFMENU_CONFIG=~/.local/state/offmenu-local/config.json");
  process.exit(2);
}

await withStorageForward(config, async (base) => {
  const gcloud = storageGcloudFor(config, { base });
  const bucket = config.manifests.bucket;
  if (values.clear) {
    const generation = (await readSleepRecords(bucket, { gcloud })).generations[app];
    if (generation === undefined) return console.log(`${app}: no sleep record`);
    await deleteRecord(bucket, "sleep", app, generation, { gcloud });
    return console.log(`${app}: sleep record removed; run: mise exec -- node cli/offmenu.ts publish`);
  }
  await writeSleepRecord(bucket, app, { v: 1, asleepSince: new Date().toISOString(), reason: "test", idleDays: null }, "0", { gcloud });
  console.log(`${app}: sleep record written; run: mise exec -- node cli/offmenu.ts publish`);
});
