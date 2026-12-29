// The maintenance commands for apps with services. A person
// with cluster admin rights runs them; they write only with --apply.
//
//   node platform/services/act.ts --apps <manifests folder> --backups <app>                     list the app's snapshots (read-only)
//   node platform/services/act.ts --apps <manifests folder> --backup-now <app> [--apply]        a manual snapshot now (crash-consistent)
//   node platform/services/act.ts --apps <manifests folder> --restore <app> --snapshot <name> [--apply]
//   node platform/services/act.ts --apps <manifests folder> --pg-upgrade <app> [--apply]        after the owner's major change is merged and published
//   node platform/services/act.ts --apps <manifests folder> --pg-confirm <app> [--apply]        the owner keeps the new major: the old data goes
//   node platform/services/act.ts --apps <manifests folder> --pg-rollback <app> [--apply]       after the revert is merged and published...
//  --test-only-<restore|pg-upgrade|pg-confirm|pg-rollback> <app> ...                         the same, on a throwaway app only, exit 3
//
// Restore, upgrade and rollback need the app stopped. Flux re-applies replicas: 1 every minute, so
// the command first suspends the Flux Kustomization that applies the app (offmenu-apps, every app's apply waits for
// these few minutes; in the per-app layout only the app's own offmenu-app-<app>; nothing is deleted
// or changed by the pause itself) and notes on it which app and
// action it is for, then scales the app to 0. At the end it scales the app to 1, resumes Flux and
// waits until the app is ready. If a step fails it stops with Flux suspended and the app at 0, so
// nothing runs on half-done data, and says how to continue (run the same command again: every step
// is idempotent) or give up.
//
// Exit 0: done (dry run or applied). 1: a check or a step failed. 2: bad arguments or manifests, or a
// test flag on an app it may not touch. 3: a --test-only- flag (dry run or applied).
import { parseArgs } from "node:util";

import { loadConfig, requireCloudProfile } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { persistentVolumeClaim } from "../../generator/generate.ts";
import { LEGACY_KUSTOMIZATION, kustomizationOf, ownerLabelsOf } from "../../generator/flux.ts";
import { serviceImage, servicesOf } from "../../manifest/services.ts";
import { createClaimFromSnapshot, deleteClaim, readClaim, realKubectl } from "../../reaper/cluster.ts";
import { THROWAWAY_DESCRIPTION, THROWAWAY_PREFIX } from "../../reaper/decide.ts";
import { loadApps } from "../../reaper/sources.ts";
import {
  appPods,
  createPod,
  createVolumeSnapshot,
  deletePod,
  deleteVolumeSnapshot,
  execInApp,
  MAINTENANCE_FIELD_MANAGER,
  fluxState,
  listBackups,
  podLogs,
  readDeployment,
  readPod,
  resumeFlux,
  scaleDeployment,
  suspendFlux,
} from "./cluster.ts";
import type { AppDeployment, Backup } from "./cluster.ts";
import type { Kubectl } from "../../reaper/cluster.ts";
import type { ReaperApp } from "../../reaper/sources.ts";
import { SNAPSHOT_KINDS, backupSnapshot, maintenanceKeys, manualSnapshotName, preUpgradeName, upgradePod, upgradePodName } from "./maintenance.ts";
import type { MaintenanceKeys } from "./maintenance.ts";

/** What every action gets: the app, the injected cluster, clock, printer and waits, and the flags. */
export interface Ctx {
  app: ReaperApp;
  apply: boolean;
  now: number;
  print: (line: string) => void;
  wait: (ms: number) => Promise<unknown>;
  pollMs: number;
  timeoutMs: number;
  snapshot: string | undefined;
  kubectl: Kubectl;
  kubeContext: string;
  config: PlatformConfig;
  keys: MaintenanceKeys;
}

/** main()'s injected dependencies (the tests pass a fake cluster, a fixed clock and no waits). */
export interface MainOptions {
  kubectl?: Kubectl | null;
  now?: number;
  print?: (line: string) => void;
  wait?: (ms: number) => Promise<unknown>;
  pollMs?: number;
  timeoutMs?: number;
  /** The configuration; by default config/load.ts reads it (--config, $OFFMENU_CONFIG, generator/platform.json). */
  config?: PlatformConfig;
}

type Values = { apps?: string; apply: boolean; snapshot?: string; config?: string; "kube-context"?: string; [flag: string]: string | boolean | undefined };

export const ACTIONS: string[] = ["backups", "backup-now", "restore", "pg-upgrade", "pg-confirm", "pg-rollback"];
export const TEST_ACTIONS: string[] = ["restore", "pg-upgrade", "pg-confirm", "pg-rollback"];
const APP = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
// The Kustomization that applies the app in the configured layout, and the field manager of an app
// Kustomization's patches (platform/services/cluster.ts MAINTENANCE_FIELD_MANAGER).
const fluxOf = (ctx: Ctx) => kustomizationOf(ctx.config, ctx.app.name);
const resumeCommand = (ctx: Ctx) =>
  `kubectl --context ${ctx.kubeContext} -n flux-system patch kustomization ${fluxOf(ctx)}${fluxOf(ctx) === LEGACY_KUSTOMIZATION ? "" : ` --field-manager=${MAINTENANCE_FIELD_MANAGER}`} --type=merge -p '${JSON.stringify({ metadata: { annotations: { [ctx.keys.maintenance]: null } }, spec: { suspend: null } })}'`;
const USAGE = `usage: node platform/services/act.ts --apps <manifests folder> --${ACTIONS.join("|--")} <app> [--snapshot <name>] [--apply]
       node platform/services/act.ts --apps <manifests folder> --test-only-${TEST_ACTIONS.join("|--test-only-")} <app> [--snapshot <name>] [--apply]
       [--config <platform configuration>] [--kube-context <context containing offmenu>, default the configuration's cluster.context]`;
const banner = (action: string) => `TEST ONLY: --test-only-${action} acts on one throwaway app. Not a real run.`;

class UsageError extends Error {}
class StepError extends Error {}

function options(argv: string[]): { values: Values; action: string; app: string; test: boolean } {
  let values: Values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apps: { type: "string" },
        apply: { type: "boolean", default: false },
        snapshot: { type: "string" },
        config: { type: "string" },
        "kube-context": { type: "string" },
        ...Object.fromEntries(ACTIONS.map((a) => [a, { type: "string" as const }])),
        ...Object.fromEntries(TEST_ACTIONS.map((a) => [`test-only-${a}`, { type: "string" as const }])),
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  if (!values.apps) throw new UsageError(`--apps is required\n${USAGE}`);
  const flags = [...ACTIONS, ...TEST_ACTIONS.map((a) => `test-only-${a}`)].filter((f) => values[f] !== undefined);
  if (flags.length !== 1) throw new UsageError(`exactly one action${flags.length ? `, not ${flags.map((f) => `--${f}`).join(", ")}` : ""}\n${USAGE}`);
  const flag = flags[0];
  // Set (filtered above), and every action flag is a string option.
  const app = values[flag] as string;
  if (!APP.test(app)) throw new UsageError(`--${flag} needs the name of one app`);
  const test = flag.startsWith("test-only-");
  const action = test ? flag.slice("test-only-".length) : flag;
  if ((action === "restore") !== (values.snapshot !== undefined)) throw new UsageError("--snapshot <name> goes with --restore (and only with it)");
  if (values.snapshot !== undefined && !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(values.snapshot))
    throw new UsageError("--snapshot needs a VolumeSnapshot name");
  if (action === "backups" && values.apply) throw new UsageError("--backups only reads");
  return { values, action, app, test };
}

/** Polls `check` until it returns a truthy value; throws StepError after timeoutMs. */
async function until<T>(ctx: Ctx, what: string, check: () => Promise<T>): Promise<NonNullable<T>> {
  for (let waited = 0; ; waited += ctx.pollMs) {
    const value = await check();
    if (value) return value;
    if (waited >= ctx.timeoutMs) throw new StepError(`${what}: not after ${Math.round(waited / 1000)} s`);
    await ctx.wait(ctx.pollMs);
  }
}

async function snapshotReady(ctx: Ctx, name: string): Promise<Backup> {
  return until(ctx, `snapshot ${ctx.app.name}/${name} ready`, async () => {
    const s = (await listBackups(ctx.kubectl, ctx.app.name, ctx.keys)).find((b) => b.name === name);
    if (s?.error) throw new StepError(`snapshot ${name}: ${s.error}`);
    return s?.ready ? s : null;
  });
}

/**
 * The app stopped for `body`: Flux suspended (with a note), replicas 0, no pod; afterwards replicas 1,
 * Flux resumed, the app ready. Resumes a run of the same app and action that stopped half way.
 */
async function whileStopped(ctx: Ctx, action: string, body: () => Promise<unknown>): Promise<void> {
  const { kubectl, print, app } = ctx;
  const note = `${app.name} ${action}`;
  const name = fluxOf(ctx);
  const waits = name === LEGACY_KUSTOMIZATION ? "every app's apply waits" : `only ${app.name}'s apply waits`;
  const flux = await fluxState(kubectl, ctx.keys, name);
  if (flux.suspended && !(flux.maintenance ?? "").startsWith(`${note} `)) {
    throw new StepError(`Flux's ${name} is suspended (${flux.maintenance ?? "by hand, no note"}): finish or undo that first`);
  }
  if (!ctx.apply) {
    print(`would suspend Flux's ${name} (${waits}), scale ${app.name} to 0 and wait until its pod is gone`);
    await body();
    print(`would scale ${app.name} to 1, resume Flux and wait until ${app.name} is ready`);
    return;
  }
  // Suspended here means suspended with this action's note (checked above).
  if (flux.suspended) print(`continuing: Flux is suspended for this action since ${flux.maintenance!.slice(note.length + 7)}`);
  else {
    await suspendFlux(kubectl, `${note} since ${new Date(ctx.now).toISOString()}`, ctx.keys, name);
    print(`suspended Flux's ${name} (resumed at the end)`);
  }
  try {
    await scaleDeployment(kubectl, app.name, 0);
    await until(ctx, `${app.name}'s pod gone`, async () => (await appPods(kubectl, app.name)).length === 0);
    print(`${app.name} scaled to 0, no pod left`);
    await body();
  } catch (error) {
    print(`ERROR: ${error.message}`);
    print(
      `Flux stays suspended and ${app.name} at 0 replicas, so nothing runs on half-done data. Fix the cause and run the same command again (it continues where it stopped).`,
    );
    print(`To give up instead and bring ${app.name} back as its volume is now: ${resumeCommand(ctx)}`);
    throw new StepError("stopped");
  }
  await scaleDeployment(kubectl, app.name, 1);
  await resumeFlux(kubectl, ctx.keys, name);
  print(`${app.name} scaled to 1; Flux resumed`);
  // No Deployment: undefined >= 1 is false, so it keeps waiting.
  await until(ctx, `${app.name} ready`, async () => ((await readDeployment(kubectl, app.name, ctx.keys))?.ready as number) >= 1);
  print(`${app.name} is ready`);
}

/** The checks every action shares: the app has services, its Deployment exists and is not asleep. */
async function liveApp(ctx: Ctx, { postgres = false }: { postgres?: boolean } = {}): Promise<AppDeployment> {
  const { app } = ctx;
  const services = servicesOf(app.manifest);
  if (!services.length) throw new StepError(`${app.name} has no services in its manifest`);
  // services is there: servicesOf found some.
  if (postgres && !app.manifest.services!.postgres) throw new StepError(`${app.name} has no postgres in its manifest`);
  const d = await readDeployment(ctx.kubectl, app.name, ctx.keys);
  if (!d) throw new StepError(`${app.name} has no Deployment (not deployed, or archived): nothing to do here`);
  if (d.asleep) throw new StepError(`${app.name} is marked asleep (its sleep record): remove the record and publish first, so replicas are Flux's again`);
  return d;
}

export async function backups(ctx: Ctx): Promise<void> {
  const list = await listBackups(ctx.kubectl, ctx.app.name, ctx.keys);
  if (!list.length) ctx.print(`${ctx.app.name}: no snapshots`);
  for (const s of list)
    ctx.print(`${s.name}  ${s.kind}  ${s.created}  ${s.ready ? "ready" : s.error ? `ERROR ${s.error}` : "not ready"}  ${s.restoreSize ?? "-"}`);
}

export async function backupNow(ctx: Ctx): Promise<void> {
  await liveApp(ctx);
  const name = manualSnapshotName(ctx.now);
  ctx.print(`${ctx.apply ? "taking" : "would take"} snapshot ${ctx.app.name}/${name} of the running app (crash-consistent)`);
  if (!ctx.apply) return;
  await createVolumeSnapshot(ctx.kubectl, backupSnapshot(ctx.keys, ctx.app.name, name, "manual"));
  const s = await snapshotReady(ctx, name);
  ctx.print(`snapshot ${name} ready (${s.restoreSize})`);
}

export async function restore(ctx: Ctx): Promise<void> {
  const { app, kubectl, print } = ctx;
  await liveApp(ctx);
  const target = (await listBackups(kubectl, app.name, ctx.keys)).find((s) => s.name === ctx.snapshot);
  if (!target) throw new StepError(`no snapshot ${ctx.snapshot} in ${app.name} (list them with --backups ${app.name})`);
  // listBackups selects by the kind label, so every listed snapshot has a kind.
  if (!SNAPSHOT_KINDS.includes(target.kind!) || !target.ready) throw new StepError(`snapshot ${ctx.snapshot} is not a ready backup`);
  const claim = await readClaim(kubectl, app.name);
  const done = claim?.dataSource?.name === ctx.snapshot;
  await whileStopped(ctx, "restore", async () => {
    if (done) return print(`${app.name}/data was already restored from ${ctx.snapshot}`);
    const safety = manualSnapshotName(ctx.now);
    if (!ctx.apply) {
      print(
        `would take a safety snapshot ${safety} of the current volume, delete ${app.name}/data and create it from ${ctx.snapshot} (taken ${target.created})`,
      );
      return;
    }
    if (claim) {
      await createVolumeSnapshot(kubectl, backupSnapshot(ctx.keys, app.name, safety, "manual"));
      await snapshotReady(ctx, safety);
      print(`safety snapshot ${safety} of the volume as it was: ready (kept 30 days; restore it the same way to undo this)`);
      await deleteClaim(kubectl, app.name);
      print(`deleted ${app.name}/data (its disk goes; the safety snapshot stays)`);
    }
    // options() refuses --restore without --snapshot.
    await createClaimFromSnapshot(kubectl, app.name, persistentVolumeClaim(app.manifest, ctx.config), ctx.snapshot!, ownerLabelsOf(ctx.config, app.name));
    print(`created ${app.name}/data from ${ctx.snapshot} (taken ${target.created})`);
  });
}

/** The Postgres majors of an upgrade to the manifest's major: from the one before it. */
function upgradeMajors(app: ReaperApp) {
  // Called after liveApp(ctx, { postgres: true }): the manifest has a postgres major.
  const to = app.manifest.services!.postgres!;
  const from = to - 1;
  if (!serviceImage("postgres", from)) throw new StepError(`Postgres ${from} is not in the catalog: an upgrade to ${to} comes from ${from}`);
  return { from, to };
}

export async function pgUpgrade(ctx: Ctx): Promise<void> {
  const { app, kubectl, print } = ctx;
  const d = await liveApp(ctx, { postgres: true });
  const { from, to } = upgradeMajors(app);
  if (d.images.postgres !== serviceImage("postgres", to)) {
    throw new StepError(
      `${app.name}'s Deployment runs ${d.images.postgres ?? "no postgres"}, not Postgres ${to}: merge and publish the owner's change to postgres: ${to} first`,
    );
  }
  const snapshot = preUpgradeName(from, to);
  const other = (await listBackups(kubectl, app.name, ctx.keys)).find((s) => s.kind === "pre-upgrade" && s.name !== snapshot);
  if (other) throw new StepError(`an earlier upgrade's snapshot ${other.name} is still there: --pg-confirm or --pg-rollback it first`);
  const podName = upgradePodName(from, to);
  await whileStopped(ctx, "pg-upgrade", async () => {
    if (!ctx.apply) {
      print(
        `would snapshot ${app.name}/data as ${snapshot} (the app stopped: fully consistent), then run pod ${podName}: dump with Postgres ${from}'s image, load into a new Postgres ${to} directory; Postgres ${from}'s data stays`,
      );
      return;
    }
    print(
      `snapshot ${snapshot}: ${await createVolumeSnapshot(kubectl, backupSnapshot(ctx.keys, app.name, snapshot, "pre-upgrade", { [ctx.keys.postgresFrom]: String(from), [ctx.keys.postgresTo]: String(to) }))}`,
    );
    const s = await snapshotReady(ctx, snapshot);
    print(`snapshot ${snapshot} ready (${s.restoreSize}): the volume before the upgrade`);
    const last = await readPod(kubectl, app.name, podName);
    if (last?.phase === "Failed") {
      // A failed pod is not run again by Kubernetes (restartPolicy Never): start a new one.
      await deletePod(kubectl, app.name, podName);
      print(`deleted the failed upgrade pod of the last run`);
    }
    print(`upgrade pod ${podName}: ${await createPod(kubectl, upgradePod(ctx.keys, app.name, from, to))}`);
    const phase = await until(ctx, `pod ${podName} finished`, async () => {
      const p = await readPod(kubectl, app.name, podName);
      if (p?.reason && /ImagePull|ErrImage|CreateContainerConfigError/.test(p.reason)) throw new StepError(`pod ${podName}: ${p.reason}`);
      return ["Succeeded", "Failed"].includes(p?.phase as string) ? p!.phase : null;
    });
    for (const c of ["dump", "load"]) for (const line of (await podLogs(kubectl, app.name, podName, c)).split("\n")) print(`  ${c}: ${line}`);
    if (phase !== "Succeeded") throw new StepError(`pod ${podName} failed (its log is above); Postgres ${from}'s data is untouched`);
    await deletePod(kubectl, app.name, podName);
    print(`Postgres ${to} holds the data; Postgres ${from}'s directory and the snapshot ${snapshot} stay until --pg-confirm`);
  });
  print(
    `next: the owner checks ${app.name}. Keep it: --pg-confirm ${app.name}. Go back: merge and publish the revert to postgres: ${from}, then --pg-rollback ${app.name}`,
  );
}

export async function pgConfirm(ctx: Ctx): Promise<void> {
  const { app, kubectl, print } = ctx;
  const d = await liveApp(ctx, { postgres: true });
  // liveApp checked that the manifest has a postgres major.
  const to = app.manifest.services!.postgres!;
  const snap = (await listBackups(kubectl, app.name, ctx.keys)).find((s) => s.kind === "pre-upgrade" && s.labels[ctx.keys.postgresTo] === String(to));
  if (!snap) throw new StepError(`${app.name} has no pre-upgrade snapshot to Postgres ${to}: nothing to confirm`);
  const from = Number(snap.labels[ctx.keys.postgresFrom]);
  if (d.images.postgres !== serviceImage("postgres", to) || d.ready < 1) throw new StepError(`${app.name} is not running ready on Postgres ${to}`);
  const old = [`/var/lib/offmenu/postgres/${from}`, `/var/lib/offmenu/postgres/upgrade-${from}-to-${to}`];
  print(`${ctx.apply ? "deleting" : "would delete"} Postgres ${from}'s data (${old.join(", ")}) in the running pod, then the snapshot ${snap.name}`);
  if (!ctx.apply) return;
  await execInApp(kubectl, app.name, "postgres", ["test", "-f", `${old[1]}/done`]);
  await execInApp(kubectl, app.name, "postgres", ["rm", "-rf", ...old]);
  await deleteVolumeSnapshot(kubectl, app.name, snap.name);
  print(`confirmed: ${app.name} is on Postgres ${to}; the old data and ${snap.name} are gone`);
}

export async function pgRollback(ctx: Ctx): Promise<void> {
  const { app, kubectl, print } = ctx;
  const d = await liveApp(ctx, { postgres: true });
  // liveApp checked that the manifest has a postgres major.
  const from = app.manifest.services!.postgres!;
  const snap = (await listBackups(kubectl, app.name, ctx.keys)).find((s) => s.kind === "pre-upgrade" && s.labels[ctx.keys.postgresFrom] === String(from));
  if (!snap) throw new StepError(`${app.name} has no pre-upgrade snapshot from Postgres ${from}: nothing to roll back to`);
  if (!snap.ready) throw new StepError(`snapshot ${snap.name} is not ready`);
  if (d.images.postgres !== serviceImage("postgres", from)) {
    throw new StepError(`${app.name}'s Deployment runs ${d.images.postgres}, not Postgres ${from}: merge and publish the revert to postgres: ${from} first`);
  }
  const claim = await readClaim(kubectl, app.name);
  await whileStopped(ctx, "pg-rollback", async () => {
    if (claim?.dataSource?.name === snap.name) return print(`${app.name}/data was already restored from ${snap.name}`);
    if (!ctx.apply) return print(`would delete ${app.name}/data and create it from ${snap.name} (the volume before the upgrade)`);
    if (claim) {
      await deleteClaim(kubectl, app.name);
      print(`deleted ${app.name}/data (the upgraded volume)`);
    }
    await createClaimFromSnapshot(kubectl, app.name, persistentVolumeClaim(app.manifest, ctx.config), snap.name, ownerLabelsOf(ctx.config, app.name));
    print(`created ${app.name}/data from ${snap.name}`);
  });
  if (!ctx.apply) return print(`then would delete the snapshot ${snap.name} (the app runs on its copy)`);
  await deleteVolumeSnapshot(kubectl, app.name, snap.name);
  print(`rolled back: ${app.name} runs Postgres ${from} on the volume as it was before the upgrade; ${snap.name} deleted`);
}

const RUN: Record<string, (ctx: Ctx) => Promise<void>> = {
  backups,
  "backup-now": backupNow,
  restore,
  "pg-upgrade": pgUpgrade,
  "pg-confirm": pgConfirm,
  "pg-rollback": pgRollback,
};

export async function main(
  argv: string[],
  {
    kubectl = null,
    now = Date.now(),
    print = console.log,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs = 5_000,
    timeoutMs = 900_000,
    config: givenConfig,
  }: MainOptions = {},
): Promise<number> {
  let parsed: ReturnType<typeof options>;
  let apps: ReaperApp[];
  let config: PlatformConfig;
  try {
    parsed = options(argv);
    config = givenConfig ?? loadConfig({ path: parsed.values.config });
    // Snapshots, restores and upgrades of the live installation's volumes (kind has no snapshot driver).
    requireCloudProfile(config, "platform/services/act.ts");
    // options() refuses a command line without --apps.
    apps = loadApps(parsed.values.apps!);
  } catch (error) {
    print(`ERROR: ${error.message}`);
    return 2;
  }
  const { values, action, app: name, test } = parsed;
  const finish = (code: number) => {
    if (test) print(banner(action));
    return code;
  };
  if (test) print(banner(action));
  const app = apps.find((a) => a.name === name);
  if (!app) return finish((print(`ERROR: no manifest for ${name}`), 2));
  if (test && (!name.startsWith(THROWAWAY_PREFIX) || !THROWAWAY_DESCRIPTION.test(app.description ?? ""))) {
    return finish(
      (print(
        `ERROR: refused: ${name} is not a throwaway app (its name starts with ${THROWAWAY_PREFIX} and its description with "Throwaway"); --test-only-${action} acts only on those`,
      ),
      2),
    );
  }
  const kubeContext = values["kube-context"] ?? config.cluster.context;
  const ctx: Ctx = {
    app,
    apply: values.apply,
    now,
    print,
    wait,
    pollMs,
    timeoutMs,
    snapshot: values.snapshot,
    kubectl: kubectl ?? realKubectl(kubeContext, { config }),
    kubeContext,
    config,
    keys: maintenanceKeys(config),
  };
  try {
    await RUN[action](ctx);
  } catch (error) {
    if (error.message !== "stopped") print(`ERROR: ${error.message}`);
    return finish(1);
  }
  if (!values.apply && action !== "backups") print("dry run: nothing changed (add --apply)");
  return finish(test ? 3 : 0);
}

if (process.argv[1]?.endsWith("/platform/services/act.ts")) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(`ERROR: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
