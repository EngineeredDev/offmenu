// Run: npx vitest run infra/scripts/validate-plan.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

import { GITHUB_POOL_MEMBERS, previewMember, PREVIEWS_POOL_MEMBERS, previewsCondition, validatePlan } from "./validate-plan.ts";

// Fixture JSON as the tests edit it: in place, along any path, often into a shape the validator must
// refuse. A precise type would need a cast on nearly every edit, so attribute values, variables and
// configuration are `any`; the structure validatePlan() walks (resource_changes, change.actions) is typed.
type Json = any;
interface TestChange {
  [field: string]: Json;
  address: string;
  mode: string;
  type: string;
  change: { actions: string[]; after: Json; before?: Json; after_unknown?: Json; importing?: Json };
}
interface TestPlan {
  [field: string]: Json;
  resource_changes: TestChange[];
  variables: Json;
  configuration: Json;
}
type Edit = (plan: TestPlan) => void;
/** A table row: the resource to edit (its address or name), the edit, and the refusal it must cause. */
type Case = [address: string, edit: (after: Json) => unknown, pattern: RegExp];
/** A table row for one resource: the edit and the refusal it must cause. */
type BucketCase = [edit: (after: Json) => unknown, pattern: RegExp];

// JSON.parse converts the Buffer to its text.
const fixture = (name: string): TestPlan => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)) as unknown as string);

const LABELS = { deployment: "offmenu", keep: "true", owner: "platform-owner" };

function main(edit: Edit = () => {}): TestPlan {
  const plan = fixture("valid-main");
  edit(plan);
  return plan;
}

function find(plan: TestPlan, address: string): TestChange {
  const change = plan.resource_changes.find((c) => c.address === address);
  assert.ok(change, `fixture has ${address}`);
  return change;
}

function add(plan: TestPlan, type: string, name: string, after: Json, actions: string[] = ["create"], extra: Partial<TestChange["change"]> = {}): void {
  plan.resource_changes.push({
    address: `${type}.${name}`,
    mode: "managed",
    type,
    change: { actions, after, after_unknown: {}, ...extra },
  });
}

function rejects(plan: TestPlan, scope: string, pattern: RegExp): void {
  assert.throws(
    () => validatePlan(plan, scope),
    (error: Error) => {
      assert.match(error.message, pattern);
      return true;
    },
  );
}

const deleted = (type: string, name: string, before: Json) => (plan: TestPlan) => add(plan, type, name, null, ["delete"], { before });

test("valid main plan passes and reports both allowances", () => {
  const result = validatePlan(main(), "main");
  assert.equal(result.changes.length, 10);
  assert.deepEqual(result.allowances.sort(), [
    "cloud NAT AUTO_ONLY: google_compute_router_nat.nat",
    "cluster DNS endpoint (IAM-gated): google_container_cluster.offmenu",
  ]);
});

test("valid bootstrap plan passes", () => {
  assert.equal(validatePlan(fixture("valid-bootstrap"), "bootstrap").changes.length, 1);
});

test("no-op resources are still checked but not reported as changes", () => {
  const plan = main((p) => {
    for (const change of p.resource_changes) change.change.actions = ["no-op"];
  });
  assert.equal(validatePlan(plan, "main").changes.length, 0);
});

// Deletes and replacements.

test("rejects deleting a disk", () => {
  rejects(main(deleted("google_compute_disk", "data", { name: "offmenu-data" })), "main", /google_compute_disk\.data: deletes a protected resource/);
});

test("rejects deleting a regional disk", () => {
  rejects(main(deleted("google_compute_region_disk", "data", {})), "main", /google_compute_region_disk\.data: deletes a protected resource/);
});

test("rejects deleting a bucket", () => {
  const plan = fixture("valid-bootstrap");
  plan.resource_changes[0].change.actions = ["delete"];
  plan.resource_changes[0].change.after = null;
  rejects(plan, "bootstrap", /google_storage_bucket\.state: deletes a protected resource/);
});

test("rejects deleting a secret and a secret version", () => {
  const plan = main((p) => {
    deleted("google_secret_manager_secret", "s", {})(p);
    deleted("google_secret_manager_secret_version", "v", {})(p);
  });
  rejects(plan, "main", /google_secret_manager_secret\.s: deletes a protected resource/);
  rejects(plan, "main", /google_secret_manager_secret_version\.v: deletes a protected resource/);
});

test("rejects deleting Twingate resources", () => {
  const plan = main((p) => {
    deleted("twingate_remote_network", "offmenu", {})(p);
    deleted("twingate_resource", "app", {})(p);
  });
  rejects(plan, "main", /twingate_remote_network\.offmenu: deletes a protected resource/);
  rejects(plan, "main", /twingate_resource\.app: deletes a protected resource/);
});

test("rejects deleting the cluster or the registry", () => {
  const plan = main((p) => {
    const cluster = find(p, "google_container_cluster.offmenu");
    cluster.change.actions = ["delete"];
    cluster.change.after = null;
    const repo = find(p, "google_artifact_registry_repository.images");
    repo.change.actions = ["delete"];
    repo.change.after = null;
  });
  rejects(plan, "main", /google_container_cluster\.offmenu: deletes a protected resource/);
  rejects(plan, "main", /google_artifact_registry_repository\.images: deletes a protected resource/);
});

test("rejects any replacement, protected or not", () => {
  const plan = main((p) => {
    find(p, "google_container_node_pool.primary").change.actions = ["delete", "create"];
    find(p, "google_compute_router.router").change.actions = ["create", "delete"];
  });
  rejects(plan, "main", /google_container_node_pool\.primary: replacement/);
  rejects(plan, "main", /google_compute_router\.router: replacement/);
});

test("rejects imports", () => {
  rejects(
    main((p) => {
      find(p, "google_compute_network.vpc").change.importing = { id: "x" };
    }),
    "main",
    /google_compute_network\.vpc: imports/,
  );
});

// External IPs.

test("rejects an external compute address, including the EXTERNAL default", () => {
  const plan = main((p) => {
    add(p, "google_compute_address", "ext", {
      name: "offmenu-ip",
      project: "not-a-google-project",
      address_type: "EXTERNAL",
      labels: LABELS,
      terraform_labels: LABELS,
    });
    add(p, "google_compute_address", "dflt", {
      name: "offmenu-ip2",
      project: "not-a-google-project",
      address_type: null,
      labels: LABELS,
      terraform_labels: LABELS,
    });
  });
  rejects(plan, "main", /google_compute_address\.ext: external or global IP address/);
  rejects(plan, "main", /google_compute_address\.dflt: external or global IP address/);
});

test("rejects a global address", () => {
  rejects(
    main((p) =>
      add(p, "google_compute_global_address", "g", {
        name: "offmenu-g",
        project: "not-a-google-project",
        address_type: "INTERNAL",
        labels: LABELS,
        terraform_labels: LABELS,
      }),
    ),
    "main",
    /google_compute_global_address\.g: external or global IP address/,
  );
});

test("rejects an instance with access_config", () => {
  rejects(
    main((p) =>
      add(p, "google_compute_instance", "vm", {
        name: "offmenu-vm",
        project: "not-a-google-project",
        labels: LABELS,
        terraform_labels: LABELS,
        network_interface: [{ access_config: [{ nat_ip: "" }] }],
      }),
    ),
    "main",
    /google_compute_instance\.vm: instance has an external IP/,
  );
});

test("rejects a cluster without private nodes", () => {
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.after.private_cluster_config = [];
    }),
    "main",
    /google_container_cluster\.offmenu: cluster nodes are not private/,
  );
});

test("rejects a node pool that turns private nodes off", () => {
  rejects(
    main((p) => {
      find(p, "google_container_node_pool.primary").change.after.network_config = [{ enable_private_nodes: false }];
    }),
    "main",
    /google_container_node_pool\.primary: node pool overrides private nodes/,
  );
});

test("rejects a public control-plane IP endpoint", () => {
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.after.private_cluster_config[0].enable_private_endpoint = false;
    }),
    "main",
    /control plane public IP endpoint is enabled/,
  );
});

test("accepts the control plane with IP endpoints fully disabled", () => {
  const plan = main((p) => {
    const after = find(p, "google_container_cluster.offmenu").change.after;
    after.private_cluster_config[0].enable_private_endpoint = null;
    after.control_plane_endpoints_config[0].ip_endpoints_config[0].enabled = false;
  });
  validatePlan(plan, "main");
});

test("rejects Cloud NAT with manual addresses", () => {
  rejects(
    main((p) => {
      const after = find(p, "google_compute_router_nat.nat").change.after;
      after.nat_ip_allocate_option = "MANUAL_ONLY";
      after.nat_ips = ["projects/not-a-google-project/regions/us-central1/addresses/offmenu-nat"];
    }),
    "main",
    /google_compute_router_nat\.nat: Cloud NAT must use AUTO_ONLY/,
  );
});

test("rejects an Autopilot cluster", () => {
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.after.enable_autopilot = true;
    }),
    "main",
    /must be Standard/,
  );
});

// External load balancers.

test("rejects external forwarding rules", () => {
  const plan = main((p) => {
    add(p, "google_compute_forwarding_rule", "ext", {
      name: "offmenu-fr",
      project: "not-a-google-project",
      load_balancing_scheme: "EXTERNAL",
      labels: LABELS,
      terraform_labels: LABELS,
    });
    add(p, "google_compute_global_forwarding_rule", "glb", {
      name: "offmenu-gfr",
      project: "not-a-google-project",
      load_balancing_scheme: "EXTERNAL_MANAGED",
      labels: LABELS,
      terraform_labels: LABELS,
    });
  });
  rejects(plan, "main", /google_compute_forwarding_rule\.ext: external forwarding rule/);
  rejects(plan, "main", /google_compute_global_forwarding_rule\.glb: external forwarding rule/);
});

test("rejects external backend services and target pools", () => {
  const plan = main((p) => {
    add(p, "google_compute_backend_service", "bs", {
      name: "offmenu-bs",
      project: "not-a-google-project",
      load_balancing_scheme: "EXTERNAL",
    });
    add(p, "google_compute_target_pool", "tp", {
      name: "offmenu-tp",
      project: "not-a-google-project",
    });
  });
  rejects(plan, "main", /google_compute_backend_service\.bs: external backend service/);
  rejects(plan, "main", /google_compute_target_pool\.tp: target pools are external/);
});

// IAM.

test("rejects allUsers and allAuthenticatedUsers members", () => {
  const plan = main((p) => {
    find(p, "google_artifact_registry_repository_iam_member.nodes_reader").change.after.member = "allUsers";
    add(p, "google_storage_bucket_iam_member", "pub", {
      bucket: "offmenu-x",
      role: "roles/storage.objectViewer",
      member: "allAuthenticatedUsers",
    });
  });
  rejects(plan, "main", /nodes_reader: grants access to allUsers/);
  rejects(plan, "main", /google_storage_bucket_iam_member\.pub: grants access to allUsers/);
});

test("rejects authoritative IAM resources", () => {
  const plan = main((p) => {
    add(p, "google_project_iam_policy", "p", {
      project: "not-a-google-project",
      policy_data: "{}",
    });
    add(p, "google_project_iam_binding", "b", {
      project: "not-a-google-project",
      role: "roles/viewer",
      members: [],
    });
    add(p, "google_storage_bucket_iam_binding", "sb", {
      bucket: "offmenu-x",
      role: "roles/storage.objectViewer",
      members: [],
    });
  });
  rejects(plan, "main", /google_project_iam_policy\.p: authoritative IAM/);
  rejects(plan, "main", /google_project_iam_binding\.b: authoritative IAM/);
  rejects(plan, "main", /google_storage_bucket_iam_binding\.sb: authoritative IAM/);
});

test("rejects project IAM for a principal this project did not create", () => {
  rejects(
    main((p) => {
      find(p, "google_project_iam_member.nodes_default").change.after.member = "user:someone@example.org";
    }),
    "main",
    /nodes_default: project IAM grant is not for a offmenu service account/,
  );
});

test("rejects broad project roles", () => {
  rejects(
    main((p) => {
      find(p, "google_project_iam_member.nodes_default").change.after.role = "roles/editor";
    }),
    "main",
    /nodes_default: project role roles\/editor is too broad/,
  );
});

// Buckets.

test("rejects a public bucket", () => {
  const plan = fixture("valid-bootstrap");
  plan.resource_changes[0].change.after.public_access_prevention = "inherited";
  rejects(plan, "bootstrap", /google_storage_bucket\.state: bucket is not private/);
});

test("rejects a bucket without uniform access, or with force_destroy", () => {
  const plan = fixture("valid-bootstrap");
  plan.resource_changes[0].change.after.uniform_bucket_level_access = false;
  plan.resource_changes[0].change.after.force_destroy = true;
  rejects(plan, "bootstrap", /bucket is not private/);
  rejects(plan, "bootstrap", /bucket allows force_destroy/);
});

// Project, labels, names, scope.

test("rejects a resource in another project", () => {
  rejects(
    main((p) => {
      find(p, "google_compute_network.vpc").change.after.project = "other-project";
    }),
    "main",
    /google_compute_network\.vpc: outside project not-a-google-project/,
  );
});

test("rejects a resource that references another project's network", () => {
  rejects(
    main((p) => {
      find(p, "google_compute_subnetwork.nodes").change.after.network = "projects/other-project/global/networks/default";
    }),
    "main",
    /google_compute_subnetwork\.nodes: references another project/,
  );
});

test("rejects a provider not pinned to not-a-google-project", () => {
  rejects(
    main((p) => {
      p.variables.project.value = "other-project";
    }),
    "main",
    /provider project is not pinned/,
  );
});

test("rejects a labelable resource missing a required label", () => {
  rejects(
    main((p) => {
      const after = find(p, "google_artifact_registry_repository.images").change.after;
      delete after.terraform_labels.keep;
    }),
    "main",
    /google_artifact_registry_repository\.images: missing labels: keep/,
  );
});

test("rejects labels unknown at plan time", () => {
  rejects(
    main((p) => {
      const change = find(p, "google_container_cluster.offmenu").change;
      delete change.after.terraform_labels;
      change.after_unknown.terraform_labels = true;
    }),
    "main",
    /google_container_cluster\.offmenu: labels are unknown/,
  );
});

test("rejects node VMs without labels", () => {
  rejects(
    main((p) => {
      find(p, "google_container_node_pool.primary").change.after.node_config[0].resource_labels = { deployment: "offmenu" };
    }),
    "main",
    /node_config\.resource_labels missing: keep, owner/,
  );
});

test("rejects a name that does not start with offmenu", () => {
  const plan = main((p) => {
    find(p, "google_compute_network.vpc").change.after.name = "default";
    find(p, "google_service_account.nodes").change.after.account_id = "gke-nodes";
    find(p, "google_artifact_registry_repository.images").change.after.repository_id = "images";
  });
  rejects(plan, "main", /google_compute_network\.vpc: name "default" does not start/);
  rejects(plan, "main", /google_service_account\.nodes: account_id "gke-nodes" does not start/);
  rejects(plan, "main", /images: repository_id "images" does not start/);
});

test("rejects an ingress allow firewall rule", () => {
  rejects(
    main((p) =>
      add(p, "google_compute_firewall", "in", {
        name: "offmenu-in",
        project: "not-a-google-project",
        direction: "INGRESS",
        allow: [{ protocol: "tcp", ports: ["443"] }],
        source_ranges: ["0.0.0.0/0"],
      }),
    ),
    "main",
    /google_compute_firewall\.in: ingress allow firewall rule/,
  );
});

test("rejects resource types outside the scope's list", () => {
  rejects(
    main((p) =>
      add(p, "google_compute_instance", "vm", {
        name: "offmenu-vm",
        project: "not-a-google-project",
        labels: LABELS,
        terraform_labels: LABELS,
        network_interface: [{}],
      }),
    ),
    "main",
    /type google_compute_instance is not allowed in main/,
  );
  const plan = fixture("valid-bootstrap");
  plan.resource_changes.push(main().resource_changes[0]);
  rejects(plan, "bootstrap", /type google_compute_network is not allowed in bootstrap/);
});

// Budget.

test("rejects more than one node in total", () => {
  rejects(
    main((p) => {
      find(p, "google_container_node_pool.primary").change.after.autoscaling = [{ min_node_count: 1, max_node_count: 3 }];
    }),
    "main",
    /3 nodes; the budget allows 1/,
  );
});

test("rejects a second cluster and a different machine type", () => {
  const plan = main((p) => {
    p.resource_changes.push(structuredClone(find(p, "google_container_cluster.offmenu")));
    p.resource_changes.at(-1)!.address = "google_container_cluster.second";
    find(p, "google_container_node_pool.primary").change.after.node_config[0].machine_type = "n2-standard-8";
  });
  rejects(plan, "main", /2 clusters; the budget allows one/);
  rejects(plan, "main", /machine type n2-standard-8/);
});

// The manifests bucket and its read grants to Flux.

const FLUX_SOURCE =
  "principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/" +
  "not-a-google-project.svc.id.goog/subject/ns/flux-system/sa/source-controller";

function withManifests(edit: Edit = () => {}): TestPlan {
  return main((p) => {
    add(p, "google_storage_bucket", "manifests", {
      name: "offmenu-manifests-not-a-google-project",
      project: "not-a-google-project",
      location: "US-CENTRAL1",
      uniform_bucket_level_access: true,
      public_access_prevention: "enforced",
      force_destroy: false,
      deletion_policy: "PREVENT",
      versioning: [{ enabled: true }],
      labels: LABELS,
      terraform_labels: LABELS,
    });
    add(p, "google_storage_bucket_iam_member", "manifests_flux_objects", {
      bucket: "offmenu-manifests-not-a-google-project",
      role: "roles/storage.objectViewer",
      member: FLUX_SOURCE,
      condition: [],
    });
    add(p, "google_storage_bucket_iam_member", "manifests_flux_bucket", {
      bucket: "offmenu-manifests-not-a-google-project",
      role: "roles/storage.bucketViewer",
      member: FLUX_SOURCE,
      condition: [],
    });
    edit(p);
  });
}
const after = (plan: TestPlan, address: string): Json => find(plan, address).change.after;

test("main accepts the manifests bucket and Flux's two read grants", () => {
  assert.equal(validatePlan(withManifests(), "main").changes.length, 13);
});

test("rejects a main bucket that Terraform could delete, empty or not roll back", () => {
  const plan = withManifests((p) => {
    after(p, "google_storage_bucket.manifests").deletion_policy = "DELETE";
    after(p, "google_storage_bucket.manifests").force_destroy = true;
    after(p, "google_storage_bucket.manifests").versioning = [{ enabled: false }];
  });
  rejects(plan, "main", /manifests: bucket deletion_policy is not PREVENT/);
  rejects(plan, "main", /manifests: bucket allows force_destroy/);
  rejects(plan, "main", /manifests: bucket has no object versioning/);
  rejects(
    withManifests((p) => {
      delete after(p, "google_storage_bucket.manifests").deletion_policy;
    }),
    "main",
    /bucket deletion_policy is not PREVENT/,
  );
});

test("rejects a public or non-offmenu manifests bucket", () => {
  const plan = withManifests((p) => {
    after(p, "google_storage_bucket.manifests").public_access_prevention = "inherited";
    after(p, "google_storage_bucket.manifests").name = "manifests";
  });
  rejects(plan, "main", /manifests: bucket is not private/);
  rejects(plan, "main", /manifests: name "manifests" does not start with offmenu/);
});

test("rejects bucket grants to anyone but a flux-system ServiceAccount of this project's pool", () => {
  for (const member of [
    "allUsers",
    "allAuthenticatedUsers",
    "user:someone@example.org",
    "serviceAccount:offmenu-nodes@not-a-google-project.iam.gserviceaccount.com",
    "serviceAccount:not-a-google-project.svc.id.goog[flux-system/source-controller]",
    FLUX_SOURCE.replace("/ns/flux-system/", "/ns/hello/"),
    FLUX_SOURCE.replace("210987654321", "123456789012"),
    FLUX_SOURCE.replace("not-a-google-project.svc.id.goog", "other-project.svc.id.goog"),
    FLUX_SOURCE.replace("principal://", "principalSet://").replace(/\/subject\/.*$/, "/namespace/flux-system"),
    `${FLUX_SOURCE}/extra`,
  ]) {
    rejects(
      withManifests((p) => {
        after(p, "google_storage_bucket_iam_member.manifests_flux_objects").member = member;
      }),
      "main",
      /manifests_flux_objects: (bucket grant is not for a flux-system|grants access to allUsers)/,
    );
  }
});

test("rejects bucket roles that are not read-only, grants on other buckets, and conditions", () => {
  const plan = withManifests((p) => {
    after(p, "google_storage_bucket_iam_member.manifests_flux_objects").role = "roles/storage.objectAdmin";
    after(p, "google_storage_bucket_iam_member.manifests_flux_bucket").bucket = "someone-elses-bucket";
    after(p, "google_storage_bucket_iam_member.manifests_flux_bucket").condition = [{ expression: "true" }];
  });
  rejects(plan, "main", /manifests_flux_objects: bucket role roles\/storage\.objectAdmin is not read-only/);
  rejects(plan, "main", /manifests_flux_bucket: bucket grant on someone-elses-bucket, not a offmenu bucket/);
  rejects(plan, "main", /manifests_flux_bucket: bucket grant has a condition/);
  rejects(
    withManifests((p) => {
      delete after(p, "google_storage_bucket_iam_member.manifests_flux_bucket").bucket;
    }),
    "main",
    /bucket grant on an unknown bucket/,
  );
});

test("rejects deleting the manifests bucket", () => {
  rejects(
    withManifests((p) => {
      const change = find(p, "google_storage_bucket.manifests").change;
      change.actions = ["delete"];
      change.after = null;
    }),
    "main",
    /google_storage_bucket\.manifests: deletes a protected resource/,
  );
});

// The provider reports an existing cluster's separately managed pool in its computed node_config
// and node_pool. A no-op or update is judged by the configuration instead (found on the first
// main plan with the nodes on the shared registry).

function clusterConfig(plan: TestPlan, expressions: Json): void {
  plan.configuration.root_module = {
    resources: [{ address: "google_container_cluster.offmenu", type: "google_container_cluster", expressions }],
  };
}

test("an existing cluster whose computed node_pool lists the managed pool passes", () => {
  const plan = main((p) => {
    const change = find(p, "google_container_cluster.offmenu").change;
    change.actions = ["no-op"];
    change.after.node_config = [{ machine_type: "e2-standard-4", resource_labels: LABELS }];
    change.after.node_pool = [{ name: "offmenu-pool" }];
    clusterConfig(p, { name: { constant_value: "offmenu" } });
  });
  validatePlan(plan, "main");
});

test("rejects an inline node pool on create, or declared in the configuration on update", () => {
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.after.node_pool = [{ name: "inline" }];
    }),
    "main",
    /google_container_cluster\.offmenu: cluster defines a default or inline node pool/,
  );
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.actions = ["update"];
      clusterConfig(p, { initial_node_count: { constant_value: 1 } });
    }),
    "main",
    /cluster defines a default or inline node pool/,
  );
  rejects(
    main((p) => {
      find(p, "google_container_cluster.offmenu").change.actions = ["no-op"];
      clusterConfig(p, { node_config: [{ machine_type: { constant_value: "e2-standard-4" } }] });
    }),
    "main",
    /cluster defines a default or inline node pool/,
  );
});

// The SQLite backup bucket, one managed folder per app and its one grant.

const BACKUPS = "offmenu-sqlite-backups-not-a-google-project";
const litestream = (ns: string) =>
  "principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/" +
  `not-a-google-project.svc.id.goog/subject/ns/${ns}/sa/litestream`;

function withBackups(edit: Edit = () => {}, alsoManifests = false): TestPlan {
  return (alsoManifests ? withManifests : main)((p) => {
    add(p, "google_storage_bucket", "sqlite_backups", {
      name: BACKUPS,
      project: "not-a-google-project",
      location: "US-CENTRAL1",
      uniform_bucket_level_access: true,
      public_access_prevention: "enforced",
      force_destroy: false,
      deletion_policy: "PREVENT",
      versioning: [{ enabled: true }],
      labels: LABELS,
      terraform_labels: LABELS,
    });
    add(p, "google_storage_managed_folder", 'sqlite_app["notes"]', { bucket: BACKUPS, name: "notes/", force_destroy: false });
    add(p, "google_storage_managed_folder_iam_member", 'sqlite_app_litestream["notes"]', {
      bucket: BACKUPS,
      managed_folder: "notes/",
      role: "roles/storage.objectUser",
      member: litestream("notes"),
      condition: [],
    });
    edit(p);
  });
}
const FOLDER = 'google_storage_managed_folder.sqlite_app["notes"]';
const GRANT = 'google_storage_managed_folder_iam_member.sqlite_app_litestream["notes"]';

test("main accepts the backup bucket, an app's folder and its one grant", () => {
  assert.equal(validatePlan(withBackups(), "main").changes.length, 13);
});

test("rejects a backup grant to anyone but that app's litestream ServiceAccount", () => {
  for (const member of [
    "allUsers",
    "user:someone@example.org",
    "serviceAccount:offmenu-nodes@not-a-google-project.iam.gserviceaccount.com",
    litestream("notes").replace("/sa/litestream", "/sa/default"),
    litestream("other"), // another app's identity on this app's folder
    litestream("notes").replace("210987654321", "123456789012"),
    litestream("notes").replace("not-a-google-project.svc.id.goog", "other-project.svc.id.goog"),
    litestream("notes")
      .replace("principal://", "principalSet://")
      .replace(/\/subject\/.*$/, "/namespace/notes"),
    `${litestream("notes")}/x`,
    litestream("Notes"),
  ]) {
    rejects(
      withBackups((p) => {
        after(p, GRANT).member = member;
      }),
      "main",
      /sqlite_app_litestream\["notes"\]: (backup folder grant (is not for a litestream|for namespace other is on folder)|grants access to allUsers)/,
    );
  }
});

test("rejects a backup grant on another folder, bucket or role, or with a condition", () => {
  const plan = withBackups((p) => {
    after(p, GRANT).managed_folder = "other/";
  });
  rejects(plan, "main", /backup folder grant for namespace notes is on folder "other\/", not notes\//);
  for (const folder of ["", "notes", "notes/sub/", "/", "../"]) {
    rejects(
      withBackups((p) => {
        after(p, GRANT).managed_folder = folder;
      }),
      "main",
      /backup folder grant for namespace notes is on folder/,
    );
  }
  rejects(
    withBackups((p) => {
      after(p, GRANT).role = "roles/storage.objectAdmin";
    }),
    "main",
    /backup folder role roles\/storage\.objectAdmin is not roles\/storage\.objectUser/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).role = "roles/storage.admin";
    }),
    "main",
    /is not roles\/storage\.objectUser/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).bucket = "offmenu-manifests-not-a-google-project";
    }),
    "main",
    /manifests bucket folder grant is not for exactly the manifest publisher/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).bucket = "offmenu-other-not-a-google-project";
    }),
    "main",
    /backup folder grant on offmenu-other-not-a-google-project, not offmenu-sqlite-backups/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).condition = [{ expression: "true", title: "x" }];
    }),
    "main",
    /backup folder grant has a condition/,
  );
});

test("rejects a managed folder outside the backup bucket, not named <app>/, or force_destroy", () => {
  rejects(
    withBackups((p) => {
      after(p, FOLDER).bucket = "offmenu-manifests-not-a-google-project";
    }),
    "main",
    /manifests bucket folder "notes\/" is not offmenu\/, releases\/, sleep\/, archive\/, warnings\/, portal\/, previews\/, preview-closed\/, preview-requests\/<app name>\/ or ci\/<app name>\//,
  );
  rejects(
    withBackups((p) => {
      after(p, FOLDER).bucket = "offmenu-other-not-a-google-project";
    }),
    "main",
    /managed folder in offmenu-other-not-a-google-project, not offmenu-sqlite-backups/,
  );
  for (const name of ["notes", "Notes/", "a/b/", "offmenu-x-very-long-name-1/", ""]) {
    rejects(
      withBackups((p) => {
        after(p, FOLDER).name = name;
      }),
      "main",
      /is not <app name>\//,
    );
  }
  rejects(
    withBackups((p) => {
      after(p, FOLDER).force_destroy = true;
    }),
    "main",
    /managed folder allows force_destroy/,
  );
});

test("deleting a backup folder is refused; revoking a grant is not", () => {
  rejects(
    withBackups((p) => {
      const change = find(p, FOLDER).change;
      change.actions = ["delete"];
      change.after = null;
    }),
    "main",
    /sqlite_app\["notes"\]: deletes a protected resource/,
  );
  const revoke = withBackups((p) => {
    const change = find(p, GRANT).change;
    change.actions = ["delete"];
    change.after = null;
  });
  assert.equal(validatePlan(revoke, "main").changes.length, 13);
});

test("the Flux bucket rule still refuses a litestream identity on the manifests bucket", () => {
  rejects(
    withManifests((p) => {
      after(p, "google_storage_bucket_iam_member.manifests_flux_objects").member = litestream("notes");
    }),
    "main",
    /bucket grant is not for a flux-system/,
  );
});

test("existing bucket grants read back as b/<bucket> are the same bucket (first main plan after 2.3)", () => {
  const plan = withBackups((p) => {
    const flux = find(p, "google_storage_bucket_iam_member.manifests_flux_objects");
    flux.change.after.bucket = "b/offmenu-manifests-not-a-google-project";
    flux.change.actions = ["no-op"];
    after(p, GRANT).bucket = `b/${BACKUPS}`;
    after(p, FOLDER).bucket = `b/${BACKUPS}`;
  }, true);
  validatePlan(plan, "main");
  rejects(
    withManifests((p) => {
      after(p, "google_storage_bucket_iam_member.manifests_flux_objects").bucket = "b/someone-elses-bucket";
    }),
    "main",
    /bucket grant on b\/someone-elses-bucket, not a offmenu bucket/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).bucket = "b/offmenu-manifests-not-a-google-project";
    }),
    "main",
    /manifests bucket folder grant is not for exactly the manifest publisher/,
  );
  rejects(
    withBackups((p) => {
      after(p, GRANT).bucket = "b/offmenu-other-not-a-google-project";
    }),
    "main",
    /backup folder grant on b\/offmenu-other-not-a-google-project/,
  );
});

// The GitHub pool and provider, per-app
// inbox repositories, request folders and their grants. The fixture is a real plan's output for
// two registered apps (from-github 123456789, other 987654321) and one removed app's inbox.

const POOL = "projects/210987654321/locations/global/workloadIdentityPools/offmenu-github";
const repoMember = (id: string) => `principalSet://iam.googleapis.com/${POOL}/attribute.repository_id/${id}`;
const PROVIDER = "google_iam_workload_identity_pool_provider.github[0]";
const INBOX_GRANT = 'google_artifact_registry_repository_iam_member.ci_inbox_writer["from-github"]';
const BASE_GRANT = "google_artifact_registry_repository_iam_member.base_reader[0]";
const CI_FOLDER = 'google_storage_managed_folder.ci_inbox["from-github"]';
const CI_GRANT = 'google_storage_managed_folder_iam_member.ci_inbox_writer["from-github"]';

function withGithub(edit: Edit = () => {}): TestPlan {
  return withManifests((p) => {
    const github = fixture("github-main");
    p.variables = { ...p.variables, ...github.variables };
    p.resource_changes.push(...github.resource_changes);
    edit(p);
  });
}

test("main accepts the GitHub pool, provider, inboxes and per-app grants of a real plan", () => {
  assert.equal(validatePlan(withGithub(), "main").changes.length, 13 + 14);
});

test("the provider condition is exactly the registered repository IDs, sorted and distinct", () => {
  const plan = withGithub();
  assert.equal(
    after(plan, PROVIDER).attribute_condition,
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/main" && ' +
      'assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"]',
  );
});

test("rejects a provider with another issuer, extra audiences, inline keys or a non-OIDC block", () => {
  for (const [field, value] of [
    ["oidc", [{ issuer_uri: "https://token.actions.example.com", allowed_audiences: null, jwks_json: null }]],
    ["oidc", [{ issuer_uri: "https://token.actions.githubusercontent.com/", allowed_audiences: null, jwks_json: null }]],
    ["oidc", [{ issuer_uri: "https://token.actions.githubusercontent.com", allowed_audiences: ["anything"], jwks_json: null }]],
    ["oidc", [{ issuer_uri: "https://token.actions.githubusercontent.com", allowed_audiences: null, jwks_json: "{}" }]],
    ["oidc", []],
  ] satisfies [string, Json][]) {
    rejects(
      withGithub((p) => {
        after(p, PROVIDER)[field] = value;
      }),
      "main",
      /github\[0\]: provider must be OIDC with issuer https:\/\/token\.actions\.githubusercontent\.com/,
    );
  }
  rejects(
    withGithub((p) => {
      after(p, PROVIDER).aws = [{ account_id: "1" }];
    }),
    "main",
    /provider is not OIDC only/,
  );
});

test("rejects a provider with no condition, or one that admits more than the registered repositories", () => {
  for (const condition of [null, ""]) {
    rejects(
      withGithub((p) => {
        after(p, PROVIDER).attribute_condition = condition;
      }),
      "main",
      /provider has no attribute condition/,
    );
  }
  for (const condition of [
    "true",
    'assertion.repository_owner_id == "42"', // any repository of one owner
    'assertion.repository_owner == "someone"',
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/main" && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321","555"]',
    'assertion.event_name in ["push", "pull_request_target"] && assertion.ref == "refs/heads/main" && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"]',
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/main" && assertion.repository_id in ["123456789","987654321"]',
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/main" && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"] || true',
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"]', // any branch
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/dev" && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"]',
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref.startsWith("refs/heads/") && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["123456789","987654321"]',
  ]) {
    rejects(
      withGithub((p) => {
        after(p, PROVIDER).attribute_condition = condition;
      }),
      "main",
      /provider attribute condition is not exactly the registered repositories/,
    );
  }
});

test("rejects a provider mapping other claims (repository_owner, actor) or a different subject", () => {
  for (const mapping of [
    { "google.subject": "assertion.sub", "attribute.repository_id": "assertion.repository_id" },
    { "google.subject": '"repository_id/" + assertion.repository_id + "/run/" + assertion.run_id', "attribute.repository_id": "assertion.repository_owner_id" },
    {
      "google.subject": '"repository_id/" + assertion.repository_id + "/run/" + assertion.run_id',
      "attribute.repository_id": "assertion.repository_id",
      "attribute.repository_owner": "assertion.repository_owner",
    },
    {},
  ]) {
    rejects(
      withGithub((p) => {
        after(p, PROVIDER).attribute_mapping = mapping;
      }),
      "main",
      /attribute mapping is not exactly google\.subject and attribute\.repository_id/,
    );
  }
});

test("rejects another pool or provider id, and refuses to delete the pool", () => {
  rejects(
    withGithub((p) => {
      after(p, "google_iam_workload_identity_pool.github[0]").workload_identity_pool_id = "offmenu-other";
      after(p, PROVIDER).workload_identity_pool_provider_id = "gitlab";
    }),
    "main",
    /pool offmenu-other is not offmenu-github[\s\S]*provider is not offmenu-github\/github/,
  );
  rejects(
    withGithub((p) => {
      const change = find(p, "google_iam_workload_identity_pool.github[0]").change;
      change.actions = ["delete"];
      change.after = null;
    }),
    "main",
    /github\[0\]: deletes a protected resource/,
  );
});

test("rejects an inbox grant to a broader principal set than one repository ID", () => {
  for (const member of [
    `principalSet://iam.googleapis.com/${POOL}/attribute.repository_owner/someone`,
    `principalSet://iam.googleapis.com/${POOL}/attribute.repository_owner_id/42`,
    `principalSet://iam.googleapis.com/${POOL}/*`,
    `principal://iam.googleapis.com/${POOL}/subject/repository_id/123456789/run/1`,
    repoMember("987654321"), // the other app's repository
    repoMember("123456789").replace("offmenu-github", "atlas-example-github"),
    repoMember("123456789").replace("210987654321", "123456789012"),
    "allUsers",
    "user:someone@example.org",
  ]) {
    rejects(
      withGithub((p) => {
        after(p, INBOX_GRANT).member = member;
      }),
      "main",
      /ci_inbox_writer\["from-github"\]: (registry grant on offmenu-ci-from-github is not for exactly from-github's repository|grants access to allUsers)/,
    );
  }
});

test("rejects an inbox role broader than writer, a grant on another app's inbox, or a condition", () => {
  for (const role of ["roles/artifactregistry.repoAdmin", "roles/artifactregistry.admin", "roles/artifactregistry.createOnPushRepoAdmin", "roles/owner"]) {
    rejects(
      withGithub((p) => {
        after(p, INBOX_GRANT).role = role;
      }),
      "main",
      /registry role .* is not roles\/artifactregistry\.writer/,
    );
  }
  rejects(
    withGithub((p) => {
      after(p, INBOX_GRANT).repository = "offmenu-ci-other"; // from-github's repository on other's inbox
    }),
    "main",
    /registry grant on offmenu-ci-other is not for exactly other's repository/,
  );
  for (const repository of ["offmenu-ci-", "someone-elses-repo", "offmenu-ci-removed"]) {
    rejects(
      withGithub((p) => {
        after(p, INBOX_GRANT).repository = repository;
      }),
      "main",
      /registry grant (on (offmenu-ci-|someone-elses-repo), not offmenu-ci-<app>|for removed, which is not in var\.github_apps)/,
    );
  }
  // The shared app registry: a GitHub identity may never write there.
  rejects(
    withGithub((p) => {
      after(p, INBOX_GRANT).repository = "offmenu";
    }),
    "main",
    /registry grant on offmenu is not for the offmenu-nodes service account[\s\S]*writer on offmenu is not roles\/artifactregistry\.reader/,
  );
  rejects(
    withGithub((p) => {
      after(p, INBOX_GRANT).condition = [{ expression: "true", title: "x" }];
    }),
    "main",
    /registry grant has a condition/,
  );
  // Read back from the API: the full repository name is the same repository.
  validatePlan(
    withGithub((p) => {
      after(p, INBOX_GRANT).repository = "projects/not-a-google-project/locations/us-central1/repositories/offmenu-ci-from-github";
    }),
    "main",
  );
});

test("rejects a base grant broader than read, or to anyone but the pool", () => {
  rejects(
    withGithub((p) => {
      after(p, BASE_GRANT).role = "roles/artifactregistry.writer";
    }),
    "main",
    /registry role roles\/artifactregistry\.writer on offmenu-base is not roles\/artifactregistry\.reader/,
  );
  rejects(
    withGithub((p) => {
      after(p, BASE_GRANT).member = "principalSet://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/atlas-example-github/*";
    }),
    "main",
    /registry grant on offmenu-base is not for the GitHub pool's identities/,
  );
});

test("rejects a CI folder grant on another app's folder, with a broader role, or to a broader principal", () => {
  rejects(
    withGithub((p) => {
      after(p, CI_GRANT).managed_folder = "ci/other/";
    }),
    "main",
    /CI folder grant on ci\/other\/ is not for exactly other's repository/,
  );
  for (const folder of ["ci/", "ci/from-github/x/", "ci/Bad/"]) {
    rejects(
      withGithub((p) => {
        after(p, CI_GRANT).managed_folder = folder;
      }),
      "main",
      /CI folder grant on ".*", not ci\/<app name>\//,
    );
  }
  // Outside ci/ only the manifest publisher's rule applies, which refuses a repository identity.
  for (const folder of ["offmenu/", "releases/", "from-github/"]) {
    rejects(
      withGithub((p) => {
        after(p, CI_GRANT).managed_folder = folder;
      }),
      "main",
      /manifests bucket folder grant is not for exactly the manifest publisher/,
    );
  }
  rejects(
    withGithub((p) => {
      after(p, CI_GRANT).bucket = "offmenu-sqlite-backups-not-a-google-project";
    }),
    "main",
    /CI folder grant on offmenu-sqlite-backups-not-a-google-project, not offmenu-manifests-not-a-google-project/,
  );
  for (const role of ["roles/storage.objectUser", "roles/storage.objectAdmin", "roles/storage.admin"]) {
    rejects(
      withGithub((p) => {
        after(p, CI_GRANT).role = role;
      }),
      "main",
      /CI folder role .* is not roles\/storage\.objectCreator/,
    );
  }
  rejects(
    withGithub((p) => {
      after(p, CI_GRANT).member = `principalSet://iam.googleapis.com/${POOL}/attribute.repository_owner/someone`;
    }),
    "main",
    /is not for exactly from-github's repository/,
  );
  rejects(
    withGithub((p) => {
      after(p, CI_GRANT).condition = [{ expression: "true", title: "x" }];
    }),
    "main",
    /CI folder grant has a condition/,
  );
});

test("rejects a manifests-bucket folder outside ci/<app>/ and refuses to delete one", () => {
  for (const name of ["ci/", "ci/a/b/", "ci/Bad/"]) {
    rejects(
      withGithub((p) => {
        after(p, CI_FOLDER).name = name;
      }),
      "main",
      /is not ci\/<app name>\//,
    );
  }
  // offmenu/ and releases/ are the publisher's folders (manifest-publish.tf); nothing else.
  for (const name of ["from-github/", "release-log/", "offmenu/x/"]) {
    rejects(
      withGithub((p) => {
        after(p, CI_FOLDER).name = name;
      }),
      "main",
      /manifests bucket folder ".*" is not offmenu\/, releases\/, sleep\/, archive\/, warnings\/, portal\/, previews\/, preview-closed\/, preview-requests\/<app name>\/ or ci\/<app name>\//,
    );
  }
  rejects(
    withGithub((p) => {
      after(p, CI_FOLDER).bucket = "offmenu-sqlite-backups-not-a-google-project";
    }),
    "main",
    /CI folder in offmenu-sqlite-backups-not-a-google-project, not offmenu-manifests/,
  );
  rejects(
    withGithub((p) => {
      const change = find(p, CI_FOLDER).change;
      change.actions = ["delete"];
      change.after = null;
    }),
    "main",
    /ci_inbox\["from-github"\]: deletes a protected resource/,
  );
});

test("rejects GitHub grants when var.github_apps is missing the app or malformed", () => {
  rejects(
    withGithub((p) => {
      p.variables.github_apps.value = { "from-github": "123456789" };
    }),
    "main",
    /ci_inbox_writer\["other"\]: (registry grant|CI folder grant) for other, which is not in var\.github_apps/,
  );
  rejects(
    withGithub((p) => {
      p.variables.github_apps.value = { "from-github": "abc" };
    }),
    "main",
    /var\.github_apps: is not a map of app names to numeric repository IDs/,
  );
});

test("a grant on the shared registry is only the nodes' read, never a GitHub identity", () => {
  rejects(
    main((p) => {
      find(p, "google_artifact_registry_repository_iam_member.nodes_reader").change.after.member = repoMember("123456789");
    }),
    "main",
    /nodes_reader: registry grant on offmenu is not for the offmenu-nodes service account/,
  );
  rejects(
    main((p) => {
      find(p, "google_artifact_registry_repository_iam_member.nodes_reader").change.after.role = "roles/artifactregistry.writer";
    }),
    "main",
    /nodes_reader: registry role roles\/artifactregistry\.writer on offmenu is not roles\/artifactregistry\.reader/,
  );
});

// The static bucket, one folder per static app, read for the app's
// fetcher, write for exactly its registered repository; the pool's provider admits the static
// apps' repositories. The fixture has the form of a real plan.

const STATIC_READER = 'google_storage_managed_folder_iam_member.static_app_reader["static-test"]';
const STATIC_WRITER = 'google_storage_managed_folder_iam_member.static_app_writer["static-test"]';
const STATIC_FOLDER = 'google_storage_managed_folder.static_app["static-test"]';
const fetcher = (ns: string) =>
  `principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/subject/ns/${ns}/sa/fetcher`;

function withStatic(edit: Edit = () => {}): TestPlan {
  return withManifests((p) => {
    const statics = fixture("static-main");
    p.variables = { ...p.variables, ...statics.variables };
    p.resource_changes.push(...statics.resource_changes);
    edit(p);
  });
}

test("main accepts the static bucket, folders, grants, pool and provider of the real plan", () => {
  const changes = validatePlan(withStatic(), "main").changes.map((c) => c.address);
  for (const address of [STATIC_READER, STATIC_WRITER, STATIC_FOLDER, "google_storage_bucket.static", PROVIDER]) assert.ok(changes.includes(address), address);
  assert.equal(
    after(withStatic(), PROVIDER).attribute_condition,
    'assertion.event_name in ["push", "workflow_dispatch"] && assertion.ref == "refs/heads/main" && assertion.runner_environment == "github-hosted" && assertion.repository_id in ["900000000003"]',
  );
});

test("static folder grants: only the app's own fetcher may read, only its own repository may write", () => {
  for (const [address, edit, pattern] of [
    [STATIC_READER, (a) => (a.member = fetcher("manuals")), /namespace manuals is on folder static-test\//],
    [STATIC_READER, (a) => (a.member = fetcher("static-test").replace("/sa/fetcher", "/sa/default")), /not in var\.static_github_apps|not for exactly/],
    [STATIC_READER, (a) => (a.role = "roles/storage.objectUser"), /read role roles\/storage\.objectUser/],
    [STATIC_READER, (a) => (a.managed_folder = "../"), /not <app name>\//],
    [STATIC_WRITER, (a) => (a.member = repoMember("987654321")), /not for exactly static-test's fetcher or repository/],
    [STATIC_WRITER, (a) => (a.member = `principalSet://iam.googleapis.com/${POOL}/*`), /not for exactly/],
    [STATIC_WRITER, (a) => (a.role = "roles/storage.admin"), /write role roles\/storage\.admin/],
    [STATIC_WRITER, (a) => (a.managed_folder = "manuals/"), /manuals is not in var\.static_github_apps/],
    [STATIC_WRITER, (a) => (a.condition = [{ expression: "true", title: "x" }]), /has a condition/],
    [STATIC_FOLDER, (a) => (a.name = "static-test/releases/"), /not <app name>\//],
    [STATIC_FOLDER, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withStatic((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  rejects(
    withStatic((p) => {
      p.variables.static_github_apps.value = { "static-test": "x" };
    }),
    "main",
    /var\.static_github_apps: is not a map/,
  );
});

test("the provider must admit exactly the static apps' repositories as well", () => {
  rejects(
    withStatic((p) => {
      p.variables.static_github_apps.value = { "static-test": "900000000003", other: "555" };
    }),
    "main",
    /attribute condition is not exactly the registered repositories/,
  );
  rejects(
    withStatic((p) => {
      after(p, PROVIDER).attribute_condition = after(p, PROVIDER).attribute_condition.replace('["900000000003"]', '["900000000003","555"]');
    }),
    "main",
    /attribute condition is not exactly/,
  );
});

test("the static bucket is private, versioned and protected like the others", () => {
  rejects(
    withStatic((p) => (after(p, "google_storage_bucket.static").public_access_prevention = "inherited")),
    "main",
    /bucket is not private/,
  );
  rejects(
    withStatic((p) => (after(p, "google_storage_bucket.static").versioning = [{ enabled: false }])),
    "main",
    /no object versioning/,
  );
  rejects(
    withStatic((p) => {
      p.resource_changes.find((c) => c.address === STATIC_FOLDER)!.change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
});

test("checks the pool ID, not the full resource path, of an existing pool and provider", () => {
  const POOL_PATH = "projects/210987654321/locations/global/workloadIdentityPools/offmenu-github";
  const existing = withGithub((p) => {
    find(p, "google_iam_workload_identity_pool.github[0]").change.after.name = POOL_PATH;
    find(p, "google_iam_workload_identity_pool_provider.github[0]").change.after.name = `${POOL_PATH}/providers/github`;
  });
  assert.doesNotThrow(() => validatePlan(existing, "main"));
  rejects(
    withGithub((p) => {
      find(p, "google_iam_workload_identity_pool.github[0]").change.after.workload_identity_pool_id = "github";
    }),
    "main",
    /workload_identity_pool_id "github" does not start with offmenu/,
  );
  rejects(
    withGithub((p) => {
      find(p, "google_iam_workload_identity_pool_provider.github[0]").change.after.workload_identity_pool_id = "other-pool";
    }),
    "main",
    /workload_identity_pool_id "other-pool" does not start with offmenu/,
  );
});

// The deploy log bucket (retention policy, unlocked, no versioning), one
// folder per static app, and create-only for exactly the app's registered repository. The fixture
// has the form of a real plan.

const LOG_BUCKET = "google_storage_bucket.deploy_log";
const LOG_FOLDER = 'google_storage_managed_folder.deploy_log_app["static-test"]';
const LOG_WRITER = 'google_storage_managed_folder_iam_member.deploy_log_writer["static-test"]';

function withLog(edit: Edit = () => {}): TestPlan {
  return withStatic((p) => {
    p.resource_changes.push(...fixture("deploy-log-main").resource_changes);
    edit(p);
  });
}

test("main accepts the deploy log bucket, its folders and the repository's create-only grant", () => {
  const changes = validatePlan(withLog(), "main").changes.map((c) => c.address);
  for (const address of [LOG_BUCKET, LOG_FOLDER, LOG_WRITER, 'google_storage_managed_folder.deploy_log_app["manuals"]'])
    assert.ok(changes.includes(address), address);
  assert.deepEqual(after(withLog(), LOG_BUCKET).retention_policy, [{ is_locked: false, retention_period: "34560000" }]);
});

test("the deploy log bucket: retention, never locked by a plan, never versioned, private and protected", () => {
  for (const [edit, pattern] of [
    [(a) => (a.retention_policy = []), /needs a retention policy/],
    [(a) => (a.retention_policy = [{ is_locked: false, retention_period: "86400" }]), /needs a retention policy of at least 2592000 s/],
    [(a) => (a.retention_policy = [{ is_locked: true, retention_period: "34560000" }]), /locked \(irreversible\)/],
    [(a) => (a.versioning = [{ enabled: true }]), /must not be versioned/],
    [(a) => (a.public_access_prevention = "inherited"), /bucket is not private/],
    [(a) => (a.deletion_policy = "DELETE"), /deletion_policy is not PREVENT/],
    [(a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies BucketCase[]) {
    rejects(
      withLog((p) => edit(after(p, LOG_BUCKET))),
      "main",
      pattern,
    );
  }
  rejects(
    withLog((p) => {
      find(p, LOG_BUCKET).change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
  // The exception is for this one bucket: any other main bucket still needs versioning.
  rejects(
    withLog((p) => {
      const a = after(p, "google_storage_bucket.static");
      a.versioning = [];
      a.retention_policy = [{ is_locked: false, retention_period: "34560000" }];
    }),
    "main",
    /google_storage_bucket\.static: bucket has no object versioning/,
  );
});

test("deploy log grants: create-only, only the app's own repository, only its own folder", () => {
  for (const [address, edit, pattern] of [
    [LOG_WRITER, (a) => (a.role = "roles/storage.objectUser"), /deploy log role roles\/storage\.objectUser is not roles\/storage\.objectCreator/],
    [LOG_WRITER, (a) => (a.role = "roles/storage.objectAdmin"), /is not roles\/storage\.objectCreator/],
    [LOG_WRITER, (a) => (a.member = repoMember("987654321")), /not for exactly static-test's repository/],
    [LOG_WRITER, (a) => (a.member = `principalSet://iam.googleapis.com/${POOL}/*`), /not for exactly/],
    [LOG_WRITER, (a) => (a.member = fetcher("static-test")), /not for exactly/],
    [LOG_WRITER, (a) => (a.managed_folder = "manuals/"), /deploy log grant for manuals, which is not in var\.static_github_apps/],
    [LOG_WRITER, (a) => (a.managed_folder = "static-test/sub/"), /not <app name>\//],
    [LOG_WRITER, (a) => (a.condition = [{ expression: "true", title: "x" }]), /deploy log grant has a condition/],
    [LOG_FOLDER, (a) => (a.name = "static-test/sub/"), /not <app name>\//],
    [LOG_FOLDER, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withLog((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  rejects(
    withLog((p) => {
      find(p, LOG_FOLDER).change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
});

// The access log bucket (records deleted by age), two folders, and the
// collector's two grants. The fixture has the form of a real plan.

const AL_BUCKET = "google_storage_bucket.access_log";
const AL_RECORDS = 'google_storage_managed_folder.access_log["records/"]';
const AL_STATE = 'google_storage_managed_folder.access_log["state/"]';
const AL_RECORDS_WRITER = "google_storage_managed_folder_iam_member.access_log_records_writer";
const AL_STATE_WRITER = "google_storage_managed_folder_iam_member.access_log_state_writer";
const COLLECTOR =
  "principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/subject/ns/offmenu-access-log/sa/collector";

function withAccessLog(edit: Edit = () => {}): TestPlan {
  return main((p) => {
    p.resource_changes.push(...fixture("access-log-main").resource_changes);
    edit(p);
  });
}
const recordsRule = (a: Json): Json => a.lifecycle_rule.find((r: Json) => r.condition[0].matches_prefix?.[0] === "records/").condition[0];
const noncurrentRule = (a: Json): Json => a.lifecycle_rule.find((r: Json) => r.condition[0].days_since_noncurrent_time).condition[0];

test("main accepts the access log bucket, its two folders and the collector's two grants", () => {
  const changes = validatePlan(withAccessLog(), "main").changes.map((c) => c.address);
  for (const address of [AL_BUCKET, AL_RECORDS, AL_STATE, AL_RECORDS_WRITER, AL_STATE_WRITER]) assert.ok(changes.includes(address), address);
  assert.equal(after(withAccessLog(), AL_RECORDS_WRITER).member, COLLECTOR);
});

test("the access log bucket deletes records by age (60 to 120 days) and noncurrent versions within a week", () => {
  for (const [edit, pattern] of [
    [(a) => (a.lifecycle_rule = a.lifecycle_rule.filter((r: Json) => !r.condition[0].matches_prefix?.length)), /deleting records\/ after 60 to 120 days/],
    [(a) => (recordsRule(a).age = 30), /deleting records\/ after 60 to 120 days/],
    [(a) => (recordsRule(a).age = 400), /deleting records\/ after 60 to 120 days/],
    [(a) => (recordsRule(a).matches_prefix = ["records/manuals/"]), /deleting records\//],
    [(a) => (recordsRule(a).matches_suffix = [".gz"]), /deleting records\//],
    [(a) => (recordsRule(a).with_state = "ARCHIVED"), /deleting records\//],
    [(a) => (recordsRule(a).size_above_bytes = 1048576), /deleting records\//],
    [(a) => (a.lifecycle_rule[0].action[0].type = "SetStorageClass"), /deleting records\//],
    [(a) => (a.lifecycle_rule = a.lifecycle_rule.filter((r: Json) => !r.condition[0].days_since_noncurrent_time)), /noncurrent version within 7 days/],
    [(a) => (noncurrentRule(a).days_since_noncurrent_time = 30), /noncurrent version within 7 days/],
    [(a) => (a.versioning = []), /bucket has no object versioning/],
    [(a) => (a.public_access_prevention = "inherited"), /bucket is not private/],
    [(a) => (a.deletion_policy = "DELETE"), /deletion_policy is not PREVENT/],
    [(a) => (a.force_destroy = true), /force_destroy/],
    [(a) => (a.terraform_labels = {}), /missing labels/],
  ] satisfies BucketCase[]) {
    rejects(
      withAccessLog((p) => edit(after(p, AL_BUCKET))),
      "main",
      pattern,
    );
  }
  rejects(
    withAccessLog((p) => {
      find(p, AL_BUCKET).change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
});

test("an applied access log bucket reads back unset size conditions as 0: still a plain age rule", () => {
  validatePlan(
    withAccessLog((p) => {
      for (const rule of after(p, AL_BUCKET).lifecycle_rule) Object.assign(rule.condition[0], { size_above_bytes: 0, size_below_bytes: 0 });
      find(p, AL_BUCKET).change.actions = ["no-op"];
    }),
    "main",
  );
  rejects(
    withAccessLog((p) => {
      recordsRule(after(p, AL_BUCKET)).size_below_bytes = 1024;
    }),
    "main",
    /deleting records\//,
  );
});

test("access log grants: only the collector, create-only on records/, read-write on state/, two folders only", () => {
  for (const [address, edit, pattern] of [
    [AL_RECORDS_WRITER, (a) => (a.role = "roles/storage.objectUser"), /role roles\/storage\.objectUser on records\/ is not roles\/storage\.objectCreator/],
    [AL_RECORDS_WRITER, (a) => (a.role = "roles/storage.objectAdmin"), /is not roles\/storage\.objectCreator/],
    [AL_STATE_WRITER, (a) => (a.role = "roles/storage.objectAdmin"), /on state\/ is not roles\/storage\.objectUser/],
    [AL_STATE_WRITER, (a) => (a.member = COLLECTOR.replace("/sa/collector", "/sa/default")), /not for exactly the collector/],
    [AL_STATE_WRITER, (a) => (a.member = COLLECTOR.replace("ns/offmenu-access-log", "ns/manuals")), /not for exactly the collector/],
    [AL_RECORDS_WRITER, (a) => (a.member = `principalSet://iam.googleapis.com/${POOL}/*`), /not for exactly the collector/],
    [AL_RECORDS_WRITER, (a) => (a.member = "allUsers"), /allUsers/],
    [AL_RECORDS_WRITER, (a) => (a.managed_folder = "records/manuals/"), /not records\/ or state\//],
    [AL_RECORDS_WRITER, (a) => (a.condition = [{ expression: "true", title: "x" }]), /access log grant has a condition/],
    [AL_STATE, (a) => (a.name = "other/"), /access log folder "other\/" is not records\/ or state\//],
    [AL_STATE, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withAccessLog((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  rejects(
    withAccessLog((p) => {
      find(p, AL_RECORDS).change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
  // The collector's principal is good for this bucket only.
  rejects(
    withAccessLog((p) => {
      add(p, "google_storage_managed_folder_iam_member", "x", {
        bucket: "offmenu-sqlite-backups-not-a-google-project",
        managed_folder: "notes/",
        role: "roles/storage.objectUser",
        member: COLLECTOR,
      });
    }),
    "main",
    /not for a litestream Kubernetes ServiceAccount/,
  );
});

// Publish on merge (manifest-publish.tf): the provider `manifests`, the publisher's two folders in
// the manifests bucket and its two grants. The fixture has the form of a real plan.

const PUB_PROVIDER = "google_iam_workload_identity_pool_provider.manifests[0]";
const PUB_OFFMENU = 'google_storage_managed_folder.manifests_publish["offmenu/"]';
const PUB_RELEASES = 'google_storage_managed_folder.manifests_publish["releases/"]';
const PUB_WRITER = "google_storage_managed_folder_iam_member.manifests_publish_writer";
const PUB_READER = "google_storage_managed_folder_iam_member.manifests_publish_releases";
const PUBLISHER = `principalSet://iam.googleapis.com/${POOL}/attribute.publisher/offmenu-manifests`;
const PUBLISH_REF = "example-org/offmenu-manifests/.github/workflows/manifest-publish.yml@refs/heads/main";

function withPublish(edit: Edit = () => {}): TestPlan {
  return main((p) => {
    p.resource_changes.push(...fixture("manifest-publish-main").resource_changes);
    edit(p);
  });
}

test("main accepts the publisher's provider, two folders and two grants of the real plan", () => {
  const changes = validatePlan(withPublish(), "main").changes.map((c) => c.address);
  assert.deepEqual(changes.filter((a) => /manifests|publish/.test(a)).sort(), [PUB_PROVIDER, PUB_OFFMENU, PUB_RELEASES, PUB_READER, PUB_WRITER].sort());
  assert.equal(after(withPublish(), PUB_WRITER).member, PUBLISHER);
});

test("the publisher's condition pins repository, branch, workflow file, events and runner exactly", () => {
  const condition = after(withPublish(), PUB_PROVIDER).attribute_condition;
  for (const part of [
    'assertion.repository_id == "900000000001"',
    'assertion.ref == "refs/heads/main"',
    `assertion.workflow_ref == "${PUBLISH_REF}"`,
    `assertion.job_workflow_ref == "${PUBLISH_REF}"`,
    // Schedule, for the job previews of the same file.
    'assertion.event_name in ["push", "workflow_run", "workflow_dispatch", "schedule"]',
    'assertion.runner_environment == "github-hosted"',
  ])
    assert.ok(condition.includes(part), part);
  for (const edit of [
    (c) => c.replace('"900000000001"', '"900000000003"'),
    (c) => c.replace('refs/heads/main" && assertion.workflow_ref', 'refs/heads/dev" && assertion.workflow_ref'),
    (c) => c.replaceAll("manifest-publish.yml", "manifest-checks.yml"),
    (c) => c.replace(`assertion.job_workflow_ref == "${PUBLISH_REF}" && `, ""),
    (c) => c.replace('"schedule"]', '"schedule", "pull_request_target"]'),
    (c) => c.replace(', "schedule"]', ', "pull_request"]'),
    (c) => c.replace(' && assertion.runner_environment == "github-hosted"', ""),
    (c) => `${c} || true`,
  ] satisfies ((condition: string) => string)[]) {
    rejects(
      withPublish((p) => {
        after(p, PUB_PROVIDER).attribute_condition = edit(after(p, PUB_PROVIDER).attribute_condition);
      }),
      "main",
      /publisher provider condition is not exactly/,
    );
  }
});

test("the publisher's provider maps only the subject and a constant: never repository_id, so static grants cannot match it", () => {
  for (const edit of [
    (m) => (m["attribute.repository_id"] = "assertion.repository_id"),
    (m) => (m["attribute.publisher"] = "assertion.repository_id"),
    (m) => (m["google.subject"] = "assertion.sub"),
    (m) => delete m["attribute.publisher"],
  ] satisfies ((mapping: Json) => unknown)[]) {
    rejects(
      withPublish((p) => edit(after(p, PUB_PROVIDER).attribute_mapping)),
      "main",
      /publisher provider mapping is not exactly/,
    );
  }
  rejects(
    withPublish((p) => {
      after(p, PUB_PROVIDER).oidc[0].allowed_audiences = ["x"];
    }),
    "main",
    /manifests\[0\]: provider must be OIDC/,
  );
  rejects(
    withPublish((p) => {
      after(p, PUB_PROVIDER).workload_identity_pool_id = "offmenu-other";
    }),
    "main",
    /provider is not offmenu-github\/manifests/,
  );
});

test("publisher grants: exactly the publisher, write on offmenu/, read on releases/, nothing else in any bucket", () => {
  for (const [address, edit, pattern] of [
    [PUB_WRITER, (a) => (a.role = "roles/storage.objectAdmin"), /publisher role roles\/storage\.objectAdmin on offmenu\/ is not roles\/storage\.objectUser/],
    [PUB_READER, (a) => (a.role = "roles/storage.objectUser"), /on releases\/ is not roles\/storage\.objectViewer/],
    [PUB_WRITER, (a) => (a.managed_folder = "release-log/"), /not offmenu\/, releases\/, sleep\/, archive\/, portal\/, previews\/ or preview-closed\//],
    [PUB_WRITER, (a) => (a.member = `principalSet://iam.googleapis.com/${POOL}/*`), /not for exactly the manifest publisher/],
    [PUB_WRITER, (a) => (a.member = repoMember("900000000001")), /not for exactly the manifest publisher/],
    [PUB_WRITER, (a) => (a.condition = [{ expression: "true", title: "x" }]), /publisher grant has a condition/],
    [PUB_WRITER, (a) => (a.bucket = "offmenu-static-not-a-google-project"), /static folder grant/],
    [PUB_WRITER, (a) => (a.bucket = "offmenu-deploy-log-not-a-google-project"), /deploy log grant/],
    [PUB_WRITER, (a) => (a.bucket = "offmenu-access-log-not-a-google-project"), /not for exactly the collector/],
    [PUB_WRITER, (a) => (a.bucket = "offmenu-sqlite-backups-not-a-google-project"), /not for a litestream Kubernetes ServiceAccount/],
    [
      PUB_OFFMENU,
      (a) => (a.name = "release-log/"),
      /manifests bucket folder "release-log\/" is not offmenu\/, releases\/, sleep\/, archive\/, warnings\/, portal\/, previews\/, preview-closed\/, preview-requests\/<app name>\/ or ci\/<app name>\//,
    ],
    [PUB_OFFMENU, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withPublish((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  rejects(
    withPublish((p) => {
      add(p, "google_storage_bucket_iam_member", "publisher", {
        bucket: "offmenu-manifests-not-a-google-project",
        role: "roles/storage.objectViewer",
        member: PUBLISHER,
      });
    }),
    "main",
    /bucket grant is not for a flux-system/,
  );
  rejects(
    withPublish((p) => {
      find(p, PUB_OFFMENU).change.actions = ["delete"];
    }),
    "main",
    /deletes a protected resource/,
  );
});

// ---- The reaper's read-only report (reaper.tf), from the real plan ------------------

const REAPER_PROVIDER = "google_iam_workload_identity_pool_provider.reaper[0]";
const REAPER_DEPLOY_LOG = "google_storage_bucket_iam_member.reaper_deploy_log";
const REAPER_STATE = "google_storage_managed_folder_iam_member.reaper_access_log_state";
const REAPER_RELEASES = "google_storage_managed_folder_iam_member.reaper_releases";
const REAPER_SLEEP = "google_storage_managed_folder_iam_member.reaper_sleep";
const SLEEP_FOLDER = "google_storage_managed_folder.sleep";
const PUB_SLEEP = "google_storage_managed_folder_iam_member.manifests_publish_sleep";
const READER = `principalSet://iam.googleapis.com/${POOL}/attribute.reader/offmenu-reaper`;
const REAPER_REF = "example-org/offmenu-manifests/.github/workflows/reaper-report.yml@refs/heads/main";

function withReaper(edit: Edit = () => {}): TestPlan {
  return main((p) => {
    p.resource_changes.push(...fixture("manifest-publish-main").resource_changes, ...fixture("reaper-main").resource_changes);
    edit(p);
  });
}

test("main accepts the reaper's provider, its four read grants, the sleep/ folder and the publisher's read on it", () => {
  const changes = validatePlan(withReaper(), "main").changes.map((c) => c.address);
  for (const a of [REAPER_PROVIDER, REAPER_DEPLOY_LOG, REAPER_STATE, REAPER_RELEASES, REAPER_SLEEP, SLEEP_FOLDER, PUB_SLEEP]) assert.ok(changes.includes(a), a);
  assert.equal(after(withReaper(), REAPER_DEPLOY_LOG).role, "roles/storage.legacyBucketReader");
  assert.equal(after(withReaper(), REAPER_SLEEP).member, READER);
});

test("the reaper's condition pins repository, branch, workflow file, schedule or dispatch, and runner exactly", () => {
  const condition = after(withReaper(), REAPER_PROVIDER).attribute_condition;
  for (const part of [
    'assertion.repository_id == "900000000001"',
    `assertion.workflow_ref == "${REAPER_REF}"`,
    `assertion.job_workflow_ref == "${REAPER_REF}"`,
    'assertion.event_name in ["schedule", "workflow_dispatch"]',
  ])
    assert.ok(condition.includes(part), part);
  for (const edit of [
    (c) => c.replace('"900000000001"', '"900000000003"'),
    (c) => c.replaceAll("reaper-report.yml", "manifest-publish.yml"),
    (c) => c.replace('["schedule", "workflow_dispatch"]', '["schedule", "workflow_dispatch", "push"]'),
    (c) => c.replace('refs/heads/main" && assertion.workflow_ref', 'refs/heads/x" && assertion.workflow_ref'),
    (c) => c.replace(' && assertion.runner_environment == "github-hosted"', ""),
    (c) => `${c} || true`,
  ] satisfies ((condition: string) => string)[]) {
    rejects(
      withReaper((p) => {
        after(p, REAPER_PROVIDER).attribute_condition = edit(after(p, REAPER_PROVIDER).attribute_condition);
      }),
      "main",
      /reaper provider condition is not exactly/,
    );
  }
  for (const edit of [
    (m) => (m["attribute.repository_id"] = "assertion.repository_id"),
    (m) => (m["attribute.publisher"] = '"offmenu-manifests"'),
    (m) => (m["attribute.reader"] = "assertion.repository"),
  ] satisfies ((mapping: Json) => unknown)[]) {
    rejects(
      withReaper((p) => edit(after(p, REAPER_PROVIDER).attribute_mapping)),
      "main",
      /reaper provider mapping is not exactly/,
    );
  }
});

test("the reaper only reads: summary, releases/, sleep/ and a list of the deploy log; never records/, offmenu/ or a write role", () => {
  for (const [address, edit, pattern] of [
    [REAPER_STATE, (a) => (a.managed_folder = "records/"), /reaper's access log grant is on "records\/", not state\//],
    [REAPER_STATE, (a) => (a.role = "roles/storage.objectUser"), /reaper's access log role roles\/storage\.objectUser/],
    [REAPER_RELEASES, (a) => (a.managed_folder = "offmenu/"), /reaper's manifests bucket grant is on "offmenu\/"/],
    [REAPER_SLEEP, (a) => (a.role = "roles/storage.objectCreator"), /reaper's manifests bucket role roles\/storage\.objectCreator/],
    [REAPER_SLEEP, (a) => (a.condition = [{ expression: "true", title: "x" }]), /reaper grant has a condition/],
    [
      REAPER_DEPLOY_LOG,
      (a) => (a.role = "roles/storage.objectViewer"),
      /reaper's deploy log role roles\/storage\.objectViewer is not roles\/storage\.legacyBucketReader \(list only\)/,
    ],
    [REAPER_DEPLOY_LOG, (a) => (a.bucket = "offmenu-access-log-not-a-google-project"), /reaper's bucket grant is on offmenu-access-log/],
    [REAPER_DEPLOY_LOG, (a) => (a.member = `principalSet://iam.googleapis.com/${POOL}/*`), /bucket grant is not for a flux-system/],
    [REAPER_DEPLOY_LOG, (a) => (a.role = "roles/storage.legacyBucketWriter"), /not roles\/storage\.legacyBucketReader/],
    [PUB_SLEEP, (a) => (a.role = "roles/storage.objectUser"), /publisher role roles\/storage\.objectUser on sleep\/ is not roles\/storage\.objectViewer/],
    [SLEEP_FOLDER, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withReaper((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  // The reader's member on a static app's folder, or the static bucket: not a rule that admits it.
  rejects(
    withReaper((p) => (after(p, REAPER_SLEEP).bucket = "offmenu-static-not-a-google-project")),
    "main",
    /static folder grant/,
  );
  rejects(
    withReaper((p) => (find(p, SLEEP_FOLDER).change.actions = ["delete"])),
    "main",
    /deletes a protected resource/,
  );
});

// The portal's declared reads and the publisher's write on portal/.
const PORTAL_READER =
  "principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/subject/ns/portal/sa/platform-reader";
const MANIFESTS = "offmenu-manifests-not-a-google-project";
const DEPLOY_LOG = "offmenu-deploy-log-not-a-google-project";
const ACCESS_LOG = "offmenu-access-log-not-a-google-project";
const PR_APPS = 'google_storage_managed_folder_iam_member.platform_reader_apps["portal"]';
const PR_DEPLOYS = 'google_storage_bucket_iam_member.platform_reader_deploys["portal"]';
const PR_VISITS = 'google_storage_managed_folder_iam_member.platform_reader_visits["portal"]';
const PORTAL_FOLDER = "google_storage_managed_folder.portal";
const PUB_PORTAL = "google_storage_managed_folder_iam_member.manifests_publish_portal";

function withPortal(edit: Edit = () => {}, reads = ["apps", "deploys", "visits"]): TestPlan {
  return withReaper((p) => {
    p.variables.platform_readers = { value: { portal: reads } };
    const grant = (type: string, name: string, after: Json) =>
      p.resource_changes.push({ address: `${type}.${name}`, mode: "managed", type, change: { actions: ["create"], after, after_unknown: {} } });
    grant("google_storage_managed_folder", "portal", { bucket: MANIFESTS, name: "portal/", force_destroy: false });
    grant("google_storage_managed_folder_iam_member", "manifests_publish_portal", {
      bucket: MANIFESTS,
      managed_folder: "portal/",
      role: "roles/storage.objectUser",
      member: `principalSet://iam.googleapis.com/${POOL}/attribute.publisher/offmenu-manifests`,
      condition: [],
    });
    grant("google_storage_managed_folder_iam_member", 'platform_reader_apps["portal"]', {
      bucket: MANIFESTS,
      managed_folder: "portal/",
      role: "roles/storage.objectViewer",
      member: PORTAL_READER,
      condition: [],
    });
    grant("google_storage_bucket_iam_member", 'platform_reader_deploys["portal"]', {
      bucket: DEPLOY_LOG,
      role: "roles/storage.legacyBucketReader",
      member: PORTAL_READER,
      condition: [],
    });
    grant("google_storage_managed_folder_iam_member", 'platform_reader_visits["portal"]', {
      bucket: ACCESS_LOG,
      managed_folder: "state/",
      role: "roles/storage.objectViewer",
      member: PORTAL_READER,
      condition: [],
    });
    edit(p);
  });
}

test("Main accepts the portal's three reads, the portal/ folder and the publisher's write on it", () => {
  const changes = validatePlan(withPortal(), "main").changes.map((c) => c.address);
  for (const a of [PR_APPS, PR_DEPLOYS, PR_VISITS, PORTAL_FOLDER, PUB_PORTAL]) assert.ok(changes.includes(a), a);
  // Read back from the API the bucket is b/<name>.
  validatePlan(
    withPortal((p) => (after(p, PR_DEPLOYS).bucket = `b/${DEPLOY_LOG}`)),
    "main",
  );
});

test("A platform read is exactly one of three read-only grants, for the portal, as declared", () => {
  for (const [address, edit, pattern] of [
    [
      PR_APPS,
      (a) => (a.managed_folder = "offmenu/"),
      /platform read grant \(roles\/storage\.objectViewer on offmenu-manifests-not-a-google-project\/offmenu\/\) is not one of/,
    ],
    [PR_APPS, (a) => (a.managed_folder = "releases/"), /is not one of/],
    [PR_APPS, (a) => (a.role = "roles/storage.objectUser"), /is not one of/],
    [PR_VISITS, (a) => (a.managed_folder = "records/"), /roles\/storage\.objectViewer on offmenu-access-log-not-a-google-project\/records\/\) is not one of/],
    [PR_VISITS, (a) => (a.role = "roles/storage.objectUser"), /is not one of/],
    [PR_DEPLOYS, (a) => (a.role = "roles/storage.objectViewer"), /roles\/storage\.objectViewer on offmenu-deploy-log-not-a-google-project\) is not one of/],
    [PR_DEPLOYS, (a) => (a.bucket = "offmenu-static-not-a-google-project"), /is not one of/],
    [PR_DEPLOYS, (a) => (a.condition = [{ expression: "true", title: "x" }]), /platform read grant has a condition/],
    [
      PR_APPS,
      (a) => (a.member = a.member.replace("/ns/portal/", "/ns/manuals/")),
      /platform read grant for namespace manuals: only portal may read platform data/,
    ],
    [PUB_PORTAL, (a) => (a.role = "roles/storage.objectViewer"), /publisher role roles\/storage\.objectViewer on portal\/ is not roles\/storage\.objectUser/],
    [
      PUB_PORTAL,
      (a) => (a.member = PORTAL_READER.replace("platform-reader", "default")),
      /backup folder grant is not for a litestream|not for exactly the manifest publisher/,
    ],
    [PORTAL_FOLDER, (a) => (a.force_destroy = true), /force_destroy/],
  ] satisfies Case[]) {
    rejects(
      withPortal((p) => edit(after(p, address))),
      "main",
      pattern,
    );
  }
  // Only what var.platform_readers declares.
  rejects(
    withPortal(() => {}, ["apps"]),
    "main",
    /platform read grant "deploys" for portal is not in var\.platform_readers/,
  );
  rejects(
    withPortal((p) => delete p.variables.platform_readers),
    "main",
    /platform read grant "apps" for portal is not in var\.platform_readers/,
  );
  // Deleting the folder is refused like every managed folder.
  rejects(
    main((p) =>
      p.resource_changes.push({
        address: PORTAL_FOLDER,
        mode: "managed",
        type: "google_storage_managed_folder",
        change: { actions: ["delete"], after: null, before: { bucket: MANIFESTS, name: "portal/" } },
      }),
    ),
    "main",
    /deletes a protected resource/,
  );
});

// archive/ and warnings/ folders; the reaper reads both, the publisher archive/ only.
function withLifecycle(edit: Edit = () => {}): TestPlan {
  return withReaper((p) => {
    const clone = (address: string, name: string, change: (after: Json) => void) => {
      const c = structuredClone(find(p, address));
      c.address = address.replace(/\.[a-z_]+$/, `.${name}`);
      c.name = name;
      change(c.change.after);
      p.resource_changes.push(c);
    };
    clone(SLEEP_FOLDER, "archive", (a) => (a.name = "archive/"));
    clone(SLEEP_FOLDER, "warnings", (a) => (a.name = "warnings/"));
    clone(REAPER_SLEEP, "reaper_archive", (a) => (a.managed_folder = "archive/"));
    clone(REAPER_SLEEP, "reaper_warnings", (a) => (a.managed_folder = "warnings/"));
    clone(PUB_SLEEP, "manifests_publish_archive", (a) => (a.managed_folder = "archive/"));
    edit(p);
  });
}
const LC = (name: string) => `google_storage_managed_folder${name.startsWith("reaper") || name.startsWith("manifests") ? "_iam_member" : ""}.${name}`;

test("Main accepts the archive/ and warnings/ folders, the reaper's reads on both and the publisher's read on archive/", () => {
  const changes = validatePlan(withLifecycle(), "main").changes.map((c) => c.address);
  for (const name of ["archive", "warnings", "reaper_archive", "reaper_warnings", "manifests_publish_archive"]) assert.ok(changes.includes(LC(name)), name);
});

test("Nobody but a person writes archive/ or warnings/; the publisher never reads warnings/; folders are never deleted", () => {
  for (const [name, edit, pattern] of [
    ["reaper_archive", (a) => (a.role = "roles/storage.objectUser"), /reaper's manifests bucket role roles\/storage\.objectUser/],
    ["reaper_warnings", (a) => (a.role = "roles/storage.objectCreator"), /reaper's manifests bucket role roles\/storage\.objectCreator/],
    [
      "manifests_publish_archive",
      (a) => (a.role = "roles/storage.objectUser"),
      /publisher role roles\/storage\.objectUser on archive\/ is not roles\/storage\.objectViewer/,
    ],
    ["manifests_publish_archive", (a) => (a.managed_folder = "warnings/"), /manifests bucket folder grant on "warnings\/", not offmenu\//],
    ["warnings", (a) => (a.force_destroy = true), /force_destroy/],
    ["archive", (a) => (a.name = "archives/"), /manifests bucket folder "archives\/" is not/],
  ] satisfies Case[]) {
    rejects(
      withLifecycle((p) => edit(after(p, LC(name)))),
      "main",
      pattern,
    );
  }
  rejects(
    withLifecycle((p) => (find(p, LC("archive")).change.actions = ["delete"])),
    "main",
    /deletes a protected resource/,
  );
});

// Tier 1 secrets and their one grant each.
const SECRETS_SA = (ns: string) =>
  `principal://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/subject/ns/${ns}/sa/secrets`;
function withSecret(
  edit: Edit = () => {},
  { ids = ["tier1-test/TEST_TOKEN"], declared = { "tier1-test": ["TEST_TOKEN"] } }: { ids?: string[]; declared?: Record<string, string[]> } = {},
): TestPlan {
  return main((p) => {
    p.variables.tier1_secret_ids = { value: ids };
    p.variables.tier1_secrets = { value: declared };
    add(p, "google_secret_manager_secret", 'tier1["tier1-test/TEST_TOKEN"]', {
      project: "not-a-google-project",
      secret_id: "offmenu-tier1-test-TEST_TOKEN",
      deletion_protection: true,
      replication: [{ auto: [], user_managed: [{ replicas: [{ location: "us-central1", customer_managed_encryption: [] }] }] }],
      labels: { ...LABELS, app: "tier1-test" },
      terraform_labels: { ...LABELS, app: "tier1-test" },
      rotation: [],
      topics: [],
      ttl: null,
      expire_time: null,
    });
    add(p, "google_secret_manager_secret_iam_member", 'tier1_fetcher["tier1-test/TEST_TOKEN"]', {
      project: "not-a-google-project",
      secret_id: "offmenu-tier1-test-TEST_TOKEN",
      role: "roles/secretmanager.secretAccessor",
      member: SECRETS_SA("tier1-test"),
      condition: [],
    });
    edit(p);
  });
}
const secretOf = (p: TestPlan): Json => find(p, 'google_secret_manager_secret.tier1["tier1-test/TEST_TOKEN"]').change.after;
const grantOf = (p: TestPlan): Json => find(p, 'google_secret_manager_secret_iam_member.tier1_fetcher["tier1-test/TEST_TOKEN"]').change.after;

test("tier 1: a declared secret and its one grant pass; read back with full names they still pass", () => {
  const result = validatePlan(withSecret(), "main");
  assert.ok(result.changes.some((c) => c.type === "google_secret_manager_secret"));
  validatePlan(
    withSecret((p) => {
      secretOf(p).name = "projects/210987654321/secrets/offmenu-tier1-test-TEST_TOKEN";
      grantOf(p).secret_id = "projects/not-a-google-project/secrets/offmenu-tier1-test-TEST_TOKEN";
    }),
    "main",
  );
});

test("tier 1: a secret value never passes through Terraform", () => {
  rejects(
    withSecret((p) => add(p, "google_secret_manager_secret_version", "v", { secret: "offmenu-tier1-test-TEST_TOKEN", secret_data: "x" })),
    "main",
    /type google_secret_manager_secret_version is not allowed/,
  );
});

test("tier 1: the secret's name, region, protection and lifetime", () => {
  rejects(
    withSecret((p) => (secretOf(p).secret_id = "other-tier1-test-TEST_TOKEN")),
    "main",
    /does not start with offmenu|not offmenu-<app>-<NAME>/,
  );
  rejects(
    withSecret((p) => (secretOf(p).secret_id = "offmenu-tier1-test-lower")),
    "main",
    /not offmenu-<app>-<NAME>/,
  );
  rejects(
    withSecret(() => {}, { ids: [] }),
    "main",
    /not in var\.tier1_secret_ids/,
  );
  rejects(
    withSecret((p) => (secretOf(p).deletion_protection = false)),
    "main",
    /without deletion_protection/,
  );
  rejects(
    withSecret((p) => (secretOf(p).ttl = "86400s")),
    "main",
    /expiry/,
  );
  rejects(
    withSecret((p) => (secretOf(p).expire_time = "2027-01-01T00:00:00Z")),
    "main",
    /expiry/,
  );
  // Computed and unknown at create when nothing sets it (seen on the first real plan): fine.
  validatePlan(
    withSecret((p) => (find(p, 'google_secret_manager_secret.tier1["tier1-test/TEST_TOKEN"]').change.after_unknown = { expire_time: true, name: true })),
    "main",
  );
  rejects(
    withSecret((p) => {
      p.configuration ??= { root_module: { resources: [] } };
      p.configuration.root_module ??= { resources: [] };
      (p.configuration.root_module.resources ??= []).push({ address: "google_secret_manager_secret.tier1", expressions: { ttl: { constant_value: "3600s" } } });
    }),
    "main",
    /expiry/,
  );
  rejects(
    withSecret((p) => (secretOf(p).topics = [{ name: "projects/not-a-google-project/topics/x" }])),
    "main",
    /rotation or notification topics/,
  );
  rejects(
    withSecret((p) => (secretOf(p).replication = [{ auto: [{}], user_managed: [] }])),
    "main",
    /replicated to us-central1 only/,
  );
  rejects(
    withSecret((p) => (secretOf(p).replication[0].user_managed[0].replicas[0].location = "europe-west1")),
    "main",
    /replicated to us-central1 only/,
  );
  rejects(
    withSecret((p) => (secretOf(p).terraform_labels = {})),
    "main",
    /missing labels/,
  );
  rejects(
    withSecret((p) => {
      const c = find(p, 'google_secret_manager_secret.tier1["tier1-test/TEST_TOKEN"]');
      c.change.actions = ["delete"];
      c.change.after = null;
    }),
    "main",
    /deletes a protected resource/,
  );
});

test("tier 1: the grant is exactly the app's own secrets identity, accessor, on a declared name", () => {
  rejects(
    withSecret((p) => (grantOf(p).member = SECRETS_SA("notes"))),
    "main",
    /grant for namespace notes on tier1-test's secret TEST_TOKEN/,
  );
  rejects(
    withSecret((p) => (grantOf(p).member = SECRETS_SA("tier1-test").replace("/sa/secrets", "/sa/default"))),
    "main",
    /not for a secrets Kubernetes ServiceAccount/,
  );
  rejects(
    withSecret(
      (p) =>
        (grantOf(p).member =
          "principalSet://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/not-a-google-project.svc.id.goog/namespace/tier1-test"),
    ),
    "main",
    /not for a secrets Kubernetes ServiceAccount/,
  );
  rejects(
    withSecret((p) => (grantOf(p).member = "user:someone@example.org")),
    "main",
    /not for a secrets Kubernetes ServiceAccount/,
  );
  rejects(
    withSecret((p) => (grantOf(p).role = "roles/secretmanager.admin")),
    "main",
    /secret role roles\/secretmanager\.admin is not roles\/secretmanager\.secretAccessor/,
  );
  rejects(
    withSecret((p) => (grantOf(p).role = "roles/secretmanager.secretVersionManager")),
    "main",
    /is not roles\/secretmanager\.secretAccessor/,
  );
  rejects(
    withSecret((p) => (grantOf(p).condition = [{ expression: "true", title: "t" }])),
    "main",
    /secret grant has a condition/,
  );
  rejects(
    withSecret(() => {}, { declared: {} }),
    "main",
    /which var\.tier1_secrets does not declare/,
  );
  rejects(
    withSecret((p) => (grantOf(p).secret_id = "offmenu-notes-TEST_TOKEN")),
    "main",
    /grant for namespace tier1-test on notes's secret/,
  );
  rejects(
    withSecret((p) =>
      add(p, "google_secret_manager_secret_iam_binding", "b", {
        secret_id: "offmenu-tier1-test-TEST_TOKEN",
        role: "roles/secretmanager.secretAccessor",
        members: [],
      }),
    ),
    "main",
    /authoritative IAM|not allowed/,
  );
});

// An app's own bucket, its HMAC identity and the one grant between them.
const FILES_BUCKET = "offmenu-files-atlas-not-a-google-project";
const FILES_SA = "serviceAccount:offmenu-f-atlas@not-a-google-project.iam.gserviceaccount.com";
function withFiles(edit: Edit = () => {}, { ids = ["atlas"], declared = ["atlas"] }: { ids?: string[]; declared?: string[] } = {}): TestPlan {
  return main((p) => {
    p.variables.tier1_bucket_ids = { value: ids };
    p.variables.tier1_buckets = { value: declared };
    add(p, "google_storage_bucket", 'tier1_files["atlas"]', {
      project: "not-a-google-project",
      name: FILES_BUCKET,
      location: "US-CENTRAL1",
      uniform_bucket_level_access: true,
      public_access_prevention: "enforced",
      force_destroy: false,
      deletion_policy: "PREVENT",
      versioning: [{ enabled: true }],
      cors: [{ origin: ["https://atlas.offmenu.int"], method: ["GET", "HEAD", "PUT", "POST"] }],
      labels: { ...LABELS, app: "atlas" },
      terraform_labels: { ...LABELS, app: "atlas" },
    });
    add(p, "google_service_account", 'tier1_files["atlas"]', {
      project: "not-a-google-project",
      account_id: "offmenu-f-atlas",
      display_name: "offmenu atlas bucket key",
    });
    add(p, "google_storage_bucket_iam_member", 'tier1_files["atlas"]', {
      bucket: FILES_BUCKET,
      role: "roles/storage.objectUser",
      member: FILES_SA,
      condition: [],
    });
    edit(p);
  });
}
const filesGrant = (p: TestPlan): Json => find(p, 'google_storage_bucket_iam_member.tier1_files["atlas"]').change.after;
const filesBucket = (p: TestPlan): Json => find(p, 'google_storage_bucket.tier1_files["atlas"]').change.after;

test("An app bucket, its account and its one grant pass; read back as b/<name> too", () => {
  validatePlan(withFiles(), "main");
  validatePlan(
    withFiles((p) => (filesGrant(p).bucket = `b/${FILES_BUCKET}`)),
    "main",
  );
});

test("The app bucket grant is exactly the app's own account, objectUser, for a declared app", () => {
  rejects(
    withFiles((p) => (filesGrant(p).member = "serviceAccount:offmenu-f-notes@not-a-google-project.iam.gserviceaccount.com")),
    "main",
    /is not for exactly serviceAccount:offmenu-f-atlas@/,
  );
  rejects(
    withFiles((p) => (filesGrant(p).member = "allUsers")),
    "main",
    /allUsers|is not for exactly/,
  );
  rejects(
    withFiles((p) => (filesGrant(p).role = "roles/storage.admin")),
    "main",
    /is not roles\/storage\.objectUser/,
  );
  rejects(
    withFiles((p) => (filesGrant(p).condition = [{ expression: "true", title: "t" }])),
    "main",
    /bucket grant has a condition/,
  );
  rejects(
    withFiles(() => {}, { declared: [] }),
    "main",
    /which var\.tier1_buckets does not declare/,
  );
  rejects(
    withFiles(() => {}, { ids: [], declared: [] }),
    "main",
    /var\.tier1_bucket_ids does not list/,
  );
  rejects(
    withFiles((p) => (filesBucket(p).public_access_prevention = "inherited")),
    "main",
    /bucket is not private/,
  );
  rejects(
    withFiles((p) => (filesBucket(p).versioning = [{ enabled: false }])),
    "main",
    /no object versioning/,
  );
  rejects(
    withFiles((p) => {
      const c = find(p, 'google_storage_bucket.tier1_files["atlas"]');
      c.change.actions = ["delete"];
      c.change.after = null;
    }),
    "main",
    /deletes a protected resource/,
  );
  rejects(
    withFiles((p) => add(p, "google_service_account", "x", { project: "not-a-google-project", account_id: "offmenu-f-ghost" })),
    "main",
    /offmenu-f-ghost for ghost, which var\.tier1_buckets does not declare/,
  );
  rejects(
    withFiles((p) =>
      add(p, "google_project_iam_member", "x", { project: "not-a-google-project", role: "roles/iam.serviceAccountTokenCreator", member: FILES_SA }),
    ),
    "main",
    /an app bucket identity \(offmenu-f-<app>\) holds no project role/,
  );
});

// ---------------------------------------------------------------------------------------------
// The previews pool and its one provider, the request, slot, record and deploy log
// grants. The fixture is a plan for one static parent `site` (repository 123456789) with previews: true, built from
// the resources previews.tf declares; it adds to the publisher's and the reaper's plans.

const PV_POOL = "projects/210987654321/locations/global/workloadIdentityPools/offmenu-github-previews";
const PV_PROVIDER = "google_iam_workload_identity_pool_provider.previews[0]";
const PV_REQUEST = 'google_storage_managed_folder_iam_member.preview_request_writer["site"]';
const PV_SLOT_WRITER = 'google_storage_managed_folder_iam_member.preview_slot_writer["site-pv1"]';
const PV_SLOT_READER = 'google_storage_managed_folder_iam_member.preview_slot_reader["site-pv1"]';
const PV_LOG = 'google_storage_managed_folder_iam_member.manifests_publish_preview_log["site"]';
const PV_REQUESTS_PUB = 'google_storage_managed_folder_iam_member.manifests_publish_preview_requests["site"]';
const PV_RECORDS_PUB = 'google_storage_managed_folder_iam_member.manifests_publish_previews["previews/"]';
const PV_REAPER = "google_storage_managed_folder_iam_member.reaper_previews";
const PV_MEMBER = `principalSet://iam.googleapis.com/${PV_POOL}/attribute.preview_repository_id/123456789`;

function withPreviews(edit: Edit = () => {}): TestPlan {
  return withReaper((p) => {
    const previews = fixture("previews-main");
    p.variables = { ...p.variables, ...previews.variables };
    p.resource_changes.push(...previews.resource_changes);
    edit(p);
  });
}

test("main accepts the previews pool, its provider, the request, slot, record and deploy log grants", () => {
  const changes = validatePlan(withPreviews(), "main").changes.map((c) => c.address);
  for (const a of [PV_PROVIDER, PV_REQUEST, PV_SLOT_WRITER, PV_SLOT_READER, PV_LOG, PV_REQUESTS_PUB, PV_RECORDS_PUB, PV_REAPER])
    assert.ok(changes.includes(a), a);
  assert.equal(after(withPreviews(), PV_REQUEST).member, PV_MEMBER);
});

test("the previews provider is pinned: one provider id, OIDC from GitHub with the default audience, the mapping and the condition exactly", () => {
  for (const [edit, pattern] of [
    [(a: Json) => (a.workload_identity_pool_provider_id = "github"), /provider is not offmenu-github-previews\/previews/],
    [(a: Json) => (a.oidc = [{ issuer_uri: "https://token.actions.example.com", allowed_audiences: null, jwks_json: null }]), /must be OIDC with issuer/],
    [
      (a: Json) => (a.oidc = [{ issuer_uri: "https://token.actions.githubusercontent.com", allowed_audiences: ["sts.example"], jwks_json: null }]),
      /default audience/,
    ],
    [(a: Json) => (a.oidc[0].jwks_json = "{}"), /no inline keys/],
    [(a: Json) => (a.aws = [{ account_id: "1" }]), /provider is not OIDC only/],
    [
      (a: Json) => (a.attribute_mapping = { ...a.attribute_mapping, "attribute.repository_id": "assertion.repository_id" }),
      /previews provider mapping is not exactly/,
    ],
    [
      (a: Json) => (a.attribute_mapping = { "google.subject": "assertion.sub", "attribute.preview_repository_id": "assertion.repository_id" }),
      /previews provider mapping is not exactly/,
    ],
  ] satisfies [(a: Json) => unknown, RegExp][]) {
    rejects(
      withPreviews((p) => {
        edit(after(p, PV_PROVIDER));
      }),
      "main",
      pattern,
    );
  }
  for (const change of [
    (c: string) => c.replace('"pull_request"', '"pull_request_target"'),
    (c: string) => c.replace('assertion.base_ref == "main" && ', ""),
    (c: string) => c.replace(' && assertion.runner_environment == "github-hosted"', ""),
    (c: string) => c.replace('["123456789"]', '["123456789","555"]'),
    (c: string) => c.replace("@refs/heads/main", "@refs/pull/7/merge"),
    (c: string) => c.replace(' && assertion.job_workflow_ref == assertion.repository + "/.github/workflows/offmenu-preview.yml@refs/heads/main"', ""),
    (c: string) => `${c} || true`,
  ]) {
    rejects(
      withPreviews((p) => {
        after(p, PV_PROVIDER).attribute_condition = change(after(p, PV_PROVIDER).attribute_condition);
      }),
      "main",
      /previews provider condition is not exactly/,
    );
  }
});

test("a second provider in the previews pool, or a third pool, is refused", () => {
  rejects(
    withPreviews((p) => {
      add(p, "google_iam_workload_identity_pool_provider", "other[0]", { ...after(p, PV_PROVIDER), workload_identity_pool_provider_id: "other" });
    }),
    "main",
    /provider is not offmenu-github-previews\/previews/,
  );
  rejects(
    withPreviews((p) => {
      add(p, "google_iam_workload_identity_pool", "third[0]", { workload_identity_pool_id: "offmenu-github-third", project: "not-a-google-project" });
    }),
    "main",
    /pool offmenu-github-third is not offmenu-github or offmenu-github-previews/,
  );
});

test("a member of the previews pool holds create on its own request folder and nothing else; never the whole pool", () => {
  const WHOLE = `principalSet://iam.googleapis.com/${PV_POOL}/*`;
  for (const [edit, pattern] of [
    [(a: Json) => (a.member = WHOLE), /not for exactly site's repository/],
    [(a: Json) => (a.member = `principalSet://iam.googleapis.com/${PV_POOL}/attribute.preview_repository_id/555`), /not for exactly site's repository/],
    [(a: Json) => (a.role = "roles/storage.objectUser"), /previews pool role roles\/storage\.objectUser is not roles\/storage\.objectCreator/],
    [(a: Json) => (a.managed_folder = "previews/"), /not preview-requests\/<app name>\//],
    [(a: Json) => (a.managed_folder = "preview-requests/other/"), /for other, which is not in var\.preview_repositories/],
    [(a: Json) => (a.bucket = "offmenu-static-not-a-google-project"), /previews pool grant on offmenu-static-not-a-google-project/],
    [(a: Json) => (a.condition = [{ expression: "true" }]), /previews pool grant has a condition/],
  ] satisfies [(a: Json) => unknown, RegExp][]) {
    rejects(
      withPreviews((p) => {
        edit(after(p, PV_REQUEST));
      }),
      "main",
      pattern,
    );
  }
  // Any other IAM resource naming the pool: the base image read (the GitHub pool's whole-pool grant), a bucket grant.
  rejects(
    withPreviews((p) => {
      add(p, "google_artifact_registry_repository_iam_member", "base_reader[0]", {
        repository: "offmenu-base",
        location: "us-central1",
        role: "roles/artifactregistry.reader",
        member: WHOLE,
        condition: [],
        project: "not-a-google-project",
      });
    }),
    "main",
    /a grant to the previews pool offmenu-github-previews other than create on its own request folder/,
  );
  rejects(
    withPreviews((p) => {
      add(p, "google_storage_bucket_iam_member", "leak", {
        bucket: "offmenu-static-not-a-google-project",
        role: "roles/storage.objectViewer",
        member: PV_MEMBER,
        condition: [],
      });
    }),
    "main",
    /a grant to the previews pool/,
  );
});

test("the existing whole-pool member of the GitHub pool names that pool only: it can never be a previews identity", () => {
  // github.tf's base_reader member is principalSet://…/offmenu-github/*; the validator demands exactly that string.
  assert.ok(!GITHUB_POOL_MEMBERS.includes("offmenu-github-previews"));
  assert.notEqual(PREVIEWS_POOL_MEMBERS, GITHUB_POOL_MEMBERS);
  assert.equal(previewMember("123456789"), PV_MEMBER);
  assert.equal(previewsCondition({ b: "2", a: "1", c: "1" }), previewsCondition(["1", "2"]));
});

test("slot folders: the fetcher's read and the publisher's write only; the publisher on no other static folder", () => {
  for (const [address, edit, pattern] of [
    [PV_SLOT_WRITER, (a: Json) => (a.role = "roles/storage.objectAdmin"), /slot folder role roles\/storage\.objectAdmin is not roles\/storage\.objectUser/],
    [PV_SLOT_WRITER, (a: Json) => (a.managed_folder = "site/"), /not a slot folder of var\.preview_static_slots/],
    [PV_SLOT_WRITER, (a: Json) => (a.managed_folder = "other-pv1/"), /not a slot folder of var\.preview_static_slots/],
    [PV_SLOT_READER, (a: Json) => (a.member = a.member.replace("ns/site-pv1/", "ns/site-pv2/")), /namespace site-pv2 is on folder site-pv1\//],
    [PV_SLOT_READER, (a: Json) => (a.member = `principalSet://iam.googleapis.com/${POOL}/attribute.repository_id/123456789`), /site-pv1: not its fetcher/],
  ] satisfies Case[]) {
    rejects(
      withPreviews((p) => {
        edit(after(p, address));
      }),
      "main",
      pattern,
    );
  }
});

test("records, markers, request folders and the deploy log: the publisher's and the reaper's exact grants", () => {
  for (const [address, edit, pattern] of [
    [
      PV_RECORDS_PUB,
      (a: Json) => (a.role = "roles/storage.objectAdmin"),
      /publisher role roles\/storage\.objectAdmin on previews\/ is not roles\/storage\.objectUser/,
    ],
    [PV_REQUESTS_PUB, (a: Json) => (a.member = READER), /request folder grant is not for exactly the manifest publisher/],
    [PV_REQUESTS_PUB, (a: Json) => (a.managed_folder = "preview-requests/other/"), /an app with no slot in var\.preview_static_slots/],
    [
      PV_REAPER,
      (a: Json) => (a.role = "roles/storage.objectUser"),
      /the reaper's manifests bucket role roles\/storage\.objectUser is not roles\/storage\.objectViewer/,
    ],
    [PV_REAPER, (a: Json) => (a.managed_folder = "preview-requests/site/"), /request folder grant is not for exactly the manifest publisher/],
    [
      PV_LOG,
      (a: Json) => (a.role = "roles/storage.objectUser"),
      /the publisher's deploy log role roles\/storage\.objectUser is not roles\/storage\.objectCreator/,
    ],
    [PV_LOG, (a: Json) => (a.managed_folder = "manuals/"), /not the folder of an app in var\.preview_repositories/],
  ] satisfies Case[]) {
    rejects(
      withPreviews((p) => {
        edit(after(p, address));
      }),
      "main",
      pattern,
    );
  }
  rejects(
    withPreviews((p) => {
      after(p, 'google_storage_managed_folder.preview_requests["site"]').name = "preview-requests/other/";
    }),
    "main",
    /request folder "preview-requests\/other\/" for an app with no slot/,
  );
});

test("deleting a request, record or slot folder, or the pool, is refused", () => {
  for (const [type, name, before] of [
    ["google_storage_managed_folder", 'preview_requests["site"]', { bucket: MANIFESTS, name: "preview-requests/site/" }],
    ["google_storage_managed_folder", 'preview_records["preview-closed/"]', { bucket: MANIFESTS, name: "preview-closed/" }],
    ["google_storage_managed_folder", 'preview_slot["site-pv1"]', { bucket: "offmenu-static-not-a-google-project", name: "site-pv1/" }],
    ["google_iam_workload_identity_pool", "previews[0]", { workload_identity_pool_id: "offmenu-github-previews" }],
  ] as [string, string, Json][]) {
    rejects(withPreviews(deleted(type, name, before)), "main", /deletes a protected resource/);
  }
});

test("the manifests bucket's Delete lifecycle rules: main's two noncurrent rules and age rules for preview-requests/ and preview-closed/ only", () => {
  const rule = (condition: Json) => ({ action: [{ type: "Delete", storage_class: "" }], condition: [condition] });
  const MAIN_RULES = [rule({ num_newer_versions: 20, with_state: "ARCHIVED" }), rule({ days_since_noncurrent_time: 30, with_state: "ARCHIVED" })];
  const R47_RULES = [
    rule({ age: 15, matches_prefix: ["preview-requests/"], with_state: "LIVE" }),
    rule({ age: 31, matches_prefix: ["preview-closed/"], with_state: "LIVE" }),
    rule({ days_since_noncurrent_time: 1, matches_prefix: ["preview-requests/", "preview-closed/"], with_state: "ARCHIVED" }),
  ];
  const plan = (rules: Json[]) =>
    withManifests((p) => {
      after(p, "google_storage_bucket.manifests").lifecycle_rule = rules;
    });
  validatePlan(plan([...MAIN_RULES, ...R47_RULES]), "main");
  for (const prefix of ["offmenu/", "previews/", "releases/", "sleep/", ""]) {
    rejects(
      plan([...MAIN_RULES, rule({ age: 1, matches_prefix: [prefix], with_state: "LIVE" })]),
      "main",
      /a Delete lifecycle rule on the manifests bucket for/,
    );
  }
  rejects(
    plan([...MAIN_RULES, rule({ age: 1, matches_prefix: ["preview-requests/", "offmenu/"] })]),
    "main",
    /for offmenu\/: only preview-requests\/ and preview-closed\//,
  );
  for (const condition of [
    { age: 1 },
    { age: 1, with_state: "ANY" },
    { days_since_noncurrent_time: 1, with_state: "ANY" },
    { age: 30, days_since_noncurrent_time: 1, with_state: "ARCHIVED" },
  ]) {
    rejects(plan([...MAIN_RULES, rule(condition)]), "main", /with no prefix may delete noncurrent versions only/);
  }
});

// ---------------------------------------------------------------------------------------------
// The slot claims' managed folder preview-slots/, objectUser for the publisher (the
// preview step creates and deletes claims, the CI publisher reads them) and objectViewer for the reaper's report.

const SLOTS_FOLDER = 'google_storage_managed_folder.preview_records["preview-slots/"]';
const SLOTS_PUB = 'google_storage_managed_folder_iam_member.manifests_publish_previews["preview-slots/"]';
const SLOTS_REAPER = "google_storage_managed_folder_iam_member.reaper_preview_slots";
const PUBLISHER_MEMBER =
  "principalSet://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/offmenu-github/attribute.publisher/offmenu-manifests";
const REAPER_MEMBER =
  "principalSet://iam.googleapis.com/projects/210987654321/locations/global/workloadIdentityPools/offmenu-github/attribute.reader/offmenu-reaper";

function withSlots(edit: Edit = () => {}): TestPlan {
  return withPreviews((p) => {
    const bucket = "offmenu-manifests-not-a-google-project";
    p.resource_changes.push(
      {
        address: SLOTS_FOLDER,
        mode: "managed",
        type: "google_storage_managed_folder",
        change: { actions: ["create"], after: { bucket, name: "preview-slots/", force_destroy: false }, after_unknown: {} },
      },
      {
        address: SLOTS_PUB,
        mode: "managed",
        type: "google_storage_managed_folder_iam_member",
        change: {
          actions: ["create"],
          after: { bucket, managed_folder: "preview-slots/", member: PUBLISHER_MEMBER, role: "roles/storage.objectUser", condition: [] },
          after_unknown: {},
        },
      },
      {
        address: SLOTS_REAPER,
        mode: "managed",
        type: "google_storage_managed_folder_iam_member",
        change: {
          actions: ["create"],
          after: { bucket, managed_folder: "preview-slots/", member: REAPER_MEMBER, role: "roles/storage.objectViewer", condition: [] },
          after_unknown: {},
        },
      },
    );
    edit(p);
  });
}

test("main accepts the slot claims' folder, the publisher's objectUser and the reaper's objectViewer on it", () => {
  const changes = validatePlan(withSlots(), "main").changes.map((c) => c.address);
  for (const a of [SLOTS_FOLDER, SLOTS_PUB, SLOTS_REAPER]) assert.ok(changes.includes(a), a);
});

test("the slot claims' grants are exactly those: a reaper that writes, a publisher with less or more, force_destroy, a condition are refused", () => {
  for (const [address, edit, pattern] of [
    [
      SLOTS_REAPER,
      (a: Json) => (a.role = "roles/storage.objectUser"),
      /the reaper's manifests bucket role roles\/storage\.objectUser is not roles\/storage\.objectViewer/,
    ],
    [
      SLOTS_PUB,
      (a: Json) => (a.role = "roles/storage.objectViewer"),
      /publisher role roles\/storage\.objectViewer on preview-slots\/ is not roles\/storage\.objectUser/,
    ],
    [
      SLOTS_PUB,
      (a: Json) => (a.role = "roles/storage.objectAdmin"),
      /publisher role roles\/storage\.objectAdmin on preview-slots\/ is not roles\/storage\.objectUser/,
    ],
    [SLOTS_FOLDER, (a: Json) => (a.force_destroy = true), /managed folder allows force_destroy/],
    [SLOTS_PUB, (a: Json) => (a.condition = [{ expression: "true" }]), /condition/],
  ] as [string, (a: Json) => void, RegExp][]) {
    rejects(
      withSlots((p) => edit(find(p, address).change.after as Json)),
      "main",
      pattern,
    );
  }
});
