// Run: mise exec -- npx vitest run platform/services/
// The maintenance commands against a fake cluster (every kubectl call recorded and answered).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, test } from "vitest";

import { loadConfig } from "../../config/load.ts";
import type { PlatformConfig } from "../../config/load.ts";
import { serviceImage } from "../../manifest/services.ts";
import { main } from "./act.ts";
import type { Kubectl } from "../../reaper/cluster.ts";
import type { RunResult } from "../../infra/scripts/lib.ts";
import { DUMP_SCRIPT, LOAD_SCRIPT, maintenanceKeys, upgradePod } from "./maintenance.ts";

/** An object created through the fake (parsed from kubectl's stdin): the fields the fake and the tests read. */
type Created = { kind: string; metadata: { name: string; labels: Record<string, string> }; spec: { dataSource?: { name: string } } };
type FakeSnapshot = { name: string; labels: Record<string, string>; created?: string; ready?: boolean; object?: Created };
interface FakeState {
  flux: { suspend: boolean; note: string | null };
  replicas: number;
  asleep: boolean;
  image: string | null;
  // any: null once deleted, but the tests read it after a run that recreated it; narrowing it there would change an assertion.
  claim: any;
  snapshots: Map<string, FakeSnapshot>;
  pod: { object: Created; phase: string } | null;
  podPhase: string;
}
interface ClusterOptions {
  app?: string;
  postgres?: number;
  snapshots?: FakeSnapshot[];
  flux?: Partial<FakeState["flux"]>;
  asleep?: boolean;
  podPhase?: string;
  claimFrom?: string | null;
}

const NOW = Date.parse("2027-03-10T12:00:00Z");
const ACME = loadConfig({ path: fileURLToPath(new URL("../../examples/config/acme.json", import.meta.url)) });
const KEYS = maintenanceKeys(loadConfig({ path: fileURLToPath(new URL("../../generator/platform.json", import.meta.url)) }));
const dir = mkdtempSync(join(tmpdir(), "offmenu-services-act-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const manifest = (name: string, description: string, postgres: number, extra = "") =>
  `name: ${name}\ndescription: ${description}\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\nservices:\n  postgres: ${postgres}\n${extra}`;
const apps = (postgres: number) => {
  const d = mkdtempSync(join(dir, "apps-"));
  writeFileSync(join(d, "throwaway-pg.yaml"), manifest("throwaway-pg", "Throwaway test app.", postgres));
  writeFileSync(join(d, "real-app.yaml"), manifest("real-app", "A real app.", postgres));
  writeFileSync(
    join(d, "plain.yaml"),
    "name: plain\ndescription: No services.\nowner: jane.doe@example.org\ntier: 0\nsource:\n  laptop: true\ntype: container\nport: 8080\naccess:\n  everyone: true\n",
  );
  return d;
};

/** A fake cluster for one app; `calls` records every mutating call in order. */
function cluster({
  app = "throwaway-pg",
  postgres = 18,
  snapshots = [],
  flux = {},
  asleep = false,
  podPhase = "Succeeded",
  claimFrom = null,
}: ClusterOptions = {}) {
  const s: FakeState = {
    flux: { suspend: false, note: null, ...flux },
    replicas: 1,
    asleep,
    image: serviceImage("postgres", postgres),
    claim: { dataSource: claimFrom ? { name: claimFrom } : null },
    snapshots: new Map(snapshots.map((x) => [x.name, x])),
    pod: null,
    podPhase,
  };
  const calls: string[] = [];
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  const missing = (what: string): RunResult => ({ code: 1, stdout: "", stderr: `Error from server (NotFound): ${what} not found` });
  const kubectl: Kubectl = async (args, { input } = {}) => {
    const a = args.join(" ");
    if (a.startsWith("get -n flux-system kustomization")) {
      return ok(
        JSON.stringify({
          spec: s.flux.suspend ? { suspend: true } : {},
          metadata: { annotations: s.flux.note ? { "offmenu.dev/maintenance": s.flux.note } : {} },
        }),
      );
    }
    if (a.startsWith("patch -n flux-system kustomization")) {
      const p = JSON.parse(args[args.indexOf("-p") + 1]) as { spec: { suspend: boolean | null }; metadata: { annotations: Record<string, string | null> } };
      s.flux.suspend = p.spec.suspend === true;
      s.flux.note = p.metadata.annotations["offmenu.dev/maintenance"];
      calls.push(s.flux.suspend ? "flux suspend" : "flux resume");
      return ok();
    }
    if (a === `-n ${app} get deployment ${app} -o json`) {
      return ok(
        JSON.stringify({
          metadata: { annotations: s.asleep ? { "offmenu.dev/asleep-since": "2027-01-01T00:00:00Z" } : {} },
          spec: {
            replicas: s.replicas,
            template: { spec: { initContainers: [{ name: "postgres", image: s.image }], containers: [{ name: "web", image: "x" }] } },
          },
          status: { readyReplicas: s.replicas },
        }),
      );
    }
    if (a.startsWith(`-n ${app} scale deployment ${app}`)) {
      s.replicas = Number(a.split("=").pop());
      calls.push(`scale ${s.replicas}`);
      return ok();
    }
    if (a.startsWith(`-n ${app} get pods`)) return ok(JSON.stringify({ items: s.replicas ? [{ metadata: { name: "p" }, status: { phase: "Running" } }] : [] }));
    if (a.startsWith(`-n ${app} get volumesnapshots`)) {
      return ok(
        JSON.stringify({
          items: [...s.snapshots.values()].map((x) => ({
            metadata: { name: x.name, labels: x.labels, creationTimestamp: x.created ?? "2027-03-09T03:17:00Z" },
            status: { readyToUse: x.ready !== false, restoreSize: "2Gi" },
          })),
        }),
      );
    }
    if (a === "create -f - -o name") {
      // act.ts passes every created object on stdin.
      const o = JSON.parse(input!) as Created;
      calls.push(`create ${o.kind} ${o.metadata.name}`);
      if (o.kind === "VolumeSnapshot") s.snapshots.set(o.metadata.name, { name: o.metadata.name, labels: o.metadata.labels, object: o });
      if (o.kind === "Pod") {
        if (s.pod) return { code: 1, stdout: "", stderr: `Error from server (AlreadyExists): pods "${o.metadata.name}" already exists` };
        s.pod = { object: o, phase: s.podPhase };
      }
      if (o.kind === "PersistentVolumeClaim") s.claim = { object: o, dataSource: o.spec.dataSource };
      return ok();
    }
    if (a.startsWith(`-n ${app} delete volumesnapshot`)) {
      s.snapshots.delete(args[4]);
      calls.push(`delete VolumeSnapshot ${args[4]}`);
      return ok();
    }
    if (a === `-n ${app} get pvc data -o json`)
      return s.claim ? ok(JSON.stringify({ spec: { dataSource: s.claim.dataSource }, status: { phase: "Bound" } })) : missing("pvc");
    if (a.startsWith(`-n ${app} delete pvc data`)) {
      s.claim = null;
      calls.push("delete pvc data");
      return ok();
    }
    if (a.startsWith(`-n ${app} get pod `)) return s.pod ? ok(JSON.stringify({ status: { phase: s.pod.phase } })) : missing("pod");
    if (a.startsWith(`-n ${app} logs `)) return ok(`offmenu-pg-upgrade: ${args[3]} log`);
    if (a.startsWith(`-n ${app} delete pod `)) {
      s.pod = null;
      calls.push(`delete Pod ${args[4]}`);
      return ok();
    }
    if (a.startsWith(`-n ${app} exec deployment/${app} -c postgres -- `)) {
      calls.push(`exec ${args.slice(args.indexOf("--") + 1).join(" ")}`);
      return ok();
    }
    throw new Error(`unexpected kubectl ${a}`);
  };
  return { kubectl, calls, state: s };
}

const run = async (argv: string[], fake: { kubectl: Kubectl }, config?: PlatformConfig) => {
  const lines: string[] = [];
  const code = await main(argv, { kubectl: fake.kubectl, now: NOW, print: (l) => lines.push(l), wait: async () => {}, pollMs: 1, timeoutMs: 5, config });
  return { code, text: lines.join("\n") };
};
const PRE = {
  name: "pre-upgrade-17-to-18",
  labels: { "offmenu.dev/backup": "pre-upgrade", "offmenu.dev/postgres-from": "17", "offmenu.dev/postgres-to": "18" },
};

test("pg-upgrade: dry run changes nothing; applied, it stops the app under a suspended Flux, snapshots, runs the upgrade pod, and brings it back", async () => {
  const dry = cluster();
  const d = await run(["--apps", apps(18), "--pg-upgrade", "real-app"], { ...dry, kubectl: cluster({ app: "real-app" }).kubectl });
  assert.equal(d.code, 0, d.text);
  assert.match(d.text, /would snapshot real-app\/data as pre-upgrade-17-to-18 .*dump with Postgres 17's image, load into a new Postgres 18 directory/);
  assert.match(d.text, /dry run: nothing changed/);

  const fake = cluster();
  const r = await run(["--apps", apps(18), "--test-only-pg-upgrade", "throwaway-pg", "--apply"], fake);
  assert.equal(r.code, 3, r.text);
  assert.deepEqual(fake.calls, [
    "flux suspend",
    "scale 0",
    "create VolumeSnapshot pre-upgrade-17-to-18",
    "create Pod pg-upgrade-17-to-18",
    "delete Pod pg-upgrade-17-to-18",
    "scale 1",
    "flux resume",
  ]);
  const snap = fake.state.snapshots.get("pre-upgrade-17-to-18")!.object!;
  assert.deepEqual(snap.spec, { volumeSnapshotClassName: "offmenu-backup", source: { persistentVolumeClaimName: "data" } });
  assert.equal(snap.metadata.labels["offmenu.dev/backup"], "pre-upgrade");
  assert.match(r.text, /^TEST ONLY/);
  assert.match(r.text, /Postgres 17's directory and the snapshot pre-upgrade-17-to-18 stay until --pg-confirm/);
  assert.match(r.text, /TEST ONLY.*$/);
});

test("pg-upgrade refuses: not published yet, an unfinished earlier upgrade, Flux held by another action, an app asleep, a real app under a test flag", async () => {
  const notYet = await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], cluster({ postgres: 17 }));
  assert.equal(notYet.code, 1);
  assert.match(notYet.text, /runs docker\.io\/library\/postgres:17.*merge and publish the owner's change to postgres: 18 first/);
  const earlier = await run(
    ["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"],
    cluster({ snapshots: [{ ...PRE, name: "pre-upgrade-16-to-17" }] }),
  );
  assert.match(earlier.text, /earlier upgrade's snapshot pre-upgrade-16-to-17 is still there/);
  const held = cluster({ flux: { suspend: true, note: "other-app restore since x" } });
  assert.match(
    (await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], held)).text,
    /suspended \(other-app restore since x\): finish or undo that first/,
  );
  assert.deepEqual(held.calls, []);
  assert.match((await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], cluster({ asleep: true }))).text, /marked asleep/);
  const real = await run(["--apps", apps(18), "--test-only-pg-upgrade", "real-app", "--apply"], cluster({ app: "real-app" }));
  assert.equal(real.code, 2);
  assert.match(real.text, /not a throwaway app/);
  assert.match((await run(["--apps", apps(18), "--pg-upgrade", "plain"], cluster({ app: "plain" }))).text, /plain has no services/);
});

test("pg-upgrade: a failed upgrade pod stops with Flux suspended and the app at 0, and says how to continue; the rerun continues", async () => {
  const fake = cluster({ podPhase: "Failed" });
  const r = await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], fake);
  assert.equal(r.code, 1);
  assert.match(r.text, /pod pg-upgrade-17-to-18 failed .*Postgres 17's data is untouched/);
  assert.match(r.text, /Flux stays suspended and throwaway-pg at 0 replicas/);
  assert.match(r.text, /kubectl --context offmenu -n flux-system patch kustomization offmenu-app-throwaway-pg/);
  assert.ok(!fake.calls.includes("flux resume") && fake.state.replicas === 0);
  fake.state.podPhase = "Succeeded";
  const again = await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], fake);
  assert.equal(again.code, 0, again.text);
  assert.match(again.text, /continuing: Flux is suspended for this action since 2027-03-10T12:00:00.000Z/);
  assert.equal(fake.calls.filter((c) => c === "flux suspend").length, 1, "not suspended twice");
  assert.equal(fake.calls.at(-1), "flux resume");
  assert.ok(fake.calls.includes("delete Pod pg-upgrade-17-to-18") && again.text.includes("deleted the failed upgrade pod of the last run"));
});

test("pg-confirm deletes the old major's data in the running pod, then the pre-upgrade snapshot", async () => {
  const fake = cluster({ snapshots: [PRE] });
  const r = await run(["--apps", apps(18), "--pg-confirm", "throwaway-pg", "--apply"], fake);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(fake.calls, [
    "exec test -f /var/lib/offmenu/postgres/upgrade-17-to-18/done",
    "exec rm -rf /var/lib/offmenu/postgres/17 /var/lib/offmenu/postgres/upgrade-17-to-18",
    "delete VolumeSnapshot pre-upgrade-17-to-18",
  ]);
  assert.match((await run(["--apps", apps(18), "--pg-confirm", "throwaway-pg"], cluster())).text, /no pre-upgrade snapshot to Postgres 18/);
});

test("pg-rollback: after the revert is published, the claim is made again from the pre-upgrade snapshot, then the snapshot goes", async () => {
  assert.match(
    (await run(["--apps", apps(17), "--pg-rollback", "throwaway-pg", "--apply"], cluster({ snapshots: [PRE] }))).text,
    /runs docker\.io\/library\/postgres:18.*merge and publish the revert to postgres: 17 first/,
  );
  const fake = cluster({ postgres: 17, snapshots: [PRE] });
  const r = await run(["--apps", apps(17), "--pg-rollback", "throwaway-pg", "--apply"], fake);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(fake.calls, [
    "flux suspend",
    "scale 0",
    "delete pvc data",
    "create PersistentVolumeClaim data",
    "scale 1",
    "flux resume",
    "delete VolumeSnapshot pre-upgrade-17-to-18",
  ]);
  const claim = fake.state.claim.object;
  assert.deepEqual(claim.spec.dataSource, { apiGroup: "snapshot.storage.k8s.io", kind: "VolumeSnapshot", name: "pre-upgrade-17-to-18" });
  assert.equal(claim.metadata.labels["kustomize.toolkit.fluxcd.io/name"], "offmenu-app-throwaway-pg", "Flux adopts it");
  assert.equal(claim.metadata.labels["offmenu.dev/backup"], "daily");
  assert.equal(claim.spec.resources.requests.storage, "2Gi");
});

test("restore: a safety snapshot first, then the claim from the chosen backup; unknown or unready snapshots refused; a rerun after the swap skips it", async () => {
  const backup = { name: "backup-20270309t0317z", labels: { "offmenu.dev/backup": "scheduled" } };
  const fake = cluster({ snapshots: [backup] });
  const r = await run(["--apps", apps(18), "--restore", "throwaway-pg", "--snapshot", backup.name, "--apply"], fake);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(fake.calls, [
    "flux suspend",
    "scale 0",
    "create VolumeSnapshot manual-20270310t120000z",
    "delete pvc data",
    "create PersistentVolumeClaim data",
    "scale 1",
    "flux resume",
  ]);
  assert.equal(fake.state.claim.dataSource.name, backup.name);
  assert.match(r.text, /safety snapshot manual-20270310t120000z .*kept 30 days/);
  const again = cluster({ snapshots: [backup], claimFrom: backup.name });
  await run(["--apps", apps(18), "--restore", "throwaway-pg", "--snapshot", backup.name, "--apply"], again);
  assert.deepEqual(again.calls, ["flux suspend", "scale 0", "scale 1", "flux resume"]);
  assert.match((await run(["--apps", apps(18), "--restore", "throwaway-pg", "--snapshot", "nope", "--apply"], cluster())).text, /no snapshot nope/);
  assert.match(
    (
      await run(
        ["--apps", apps(18), "--restore", "throwaway-pg", "--snapshot", "x", "--apply"],
        cluster({ snapshots: [{ ...backup, name: "x", ready: false }] }),
      )
    ).text,
    /not a ready backup/,
  );
  assert.equal((await run(["--apps", apps(18), "--restore", "throwaway-pg"], cluster())).code, 2, "--snapshot is required");
});

test("the upgrade pod: restricted Pod Security, no identity, no network, old image dumps, new image loads, the app's claim", () => {
  const pod = upgradePod(KEYS, "throwaway-pg", 17, 18);
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.serviceAccountName, undefined);
  assert.deepEqual(pod.spec.securityContext, {
    runAsNonRoot: true,
    runAsUser: 10001,
    runAsGroup: 10001,
    fsGroup: 10001,
    fsGroupChangePolicy: "OnRootMismatch",
    seccompProfile: { type: "RuntimeDefault" },
  });
  const [dump] = pod.spec.initContainers;
  const [load] = pod.spec.containers;
  assert.equal(dump.image, serviceImage("postgres", 17));
  assert.equal(load.image, serviceImage("postgres", 18));
  for (const c of [dump, load]) {
    assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    assert.deepEqual(c.args, ["17", "18"]);
    assert.ok(!("ports" in c));
  }
  assert.deepEqual(
    pod.spec.volumes.map((v) => v.name),
    ["data", "postgres-run", "postgres-tmp"],
  );
  // Socket only: the image's temporary server runs with listen_addresses=''.
  assert.match(DUMP_SCRIPT, /docker_temp_server_start/);
  assert.match(LOAD_SCRIPT, /grep -v 'role "app" already exists'/);
  assert.match(LOAD_SCRIPT, /touch "\$WORK\/done"\n/);
  assert.throws(() => upgradePod(KEYS, "x", 16, 17), /must both be in the catalog/);
});

test("another configuration's keys, snapshot class and kube context (examples/config/acme.json)", async () => {
  const fake = cluster();
  const r = await run(["--apps", apps(18), "--backup-now", "throwaway-pg", "--apply"], fake, ACME);
  assert.equal(r.code, 0, r.text);
  const snap = fake.state.snapshots.get("manual-20270310t120000z")!.object!;
  assert.deepEqual(snap.metadata.labels, { "app.kubernetes.io/part-of": "offmenu", "offmenu.acme.example/backup": "manual" });
  assert.deepEqual(snap.spec, { volumeSnapshotClassName: "acme-daily", source: { persistentVolumeClaimName: "data" } });
  assert.deepEqual(upgradePod(maintenanceKeys(ACME), "throwaway-pg", 17, 18).metadata.labels, {
    "app.kubernetes.io/part-of": "offmenu",
    "offmenu.acme.example/maintenance": "pg-upgrade",
  });
  const failed = await run(["--apps", apps(18), "--pg-upgrade", "throwaway-pg", "--apply"], cluster({ podPhase: "Failed" }), ACME);
  assert.match(
    failed.text,
    /kubectl --context acme-tools -n flux-system patch kustomization offmenu-apps --type=merge -p '\{"metadata":\{"annotations":\{"offmenu\.acme\.example\/maintenance":null\}\}/,
  );
});

test("the per-app layout: only the app's own Kustomization is suspended, by the maintenance field manager", async () => {
  const today = loadConfig({ path: fileURLToPath(new URL("../../generator/platform.json", import.meta.url)) });
  const perApp = { ...today, flux: { layout: "per-app" as const } };
  const fake = cluster();
  const seen: string[] = [];
  const kubectl: Kubectl = async (args, options) => {
    if (args.join(" ").includes("flux-system")) seen.push(args.slice(0, 6).join(" "));
    return fake.kubectl(args, options);
  };
  const r = await run(["--apps", apps(18), "--test-only-pg-upgrade", "throwaway-pg", "--apply"], { kubectl }, perApp);
  assert.equal(r.code, 3, r.text);
  assert.ok(seen.length >= 3, seen.join("\n"));
  for (const call of seen) assert.match(call, /kustomization\.kustomize\.toolkit\.fluxcd\.io offmenu-app-throwaway-pg/);
  assert.ok(seen.filter((c) => c.startsWith("patch")).every((c) => c.endsWith("--field-manager=offmenu-maintenance")));
  assert.match(r.text, /suspended Flux's offmenu-app-throwaway-pg \(resumed at the end\)/);
  assert.deepEqual(fake.calls.slice(0, 1), ["flux suspend"]);
  assert.deepEqual(fake.calls.slice(-1), ["flux resume"]);
});
