// The catalog of backing services (services.json) and the manifest gate's rules for
// `services:` beyond what schema.json can say. The schema already
// refuses an unknown service or major; these rules compare a manifest with its version on main:
// a retired major cannot be newly used, a Postgres major moves one step at a time with a code
// owner (the platform's upgrade command must run), Redis and RabbitMQ never go back to an older
// major (it cannot read the newer data), and removing a service needs a code owner (its data
// stays on the volume). Only node: imports: it is exported to the manifest repository's platform/
// and used there by the checks, the publisher and the reaper report.
import { readFileSync } from "node:fs";

/** A service the platform runs as a sidecar. */
export type ServiceName = "postgres" | "redis" | "rabbitmq";
/** One major of a service in services.json: its pinned image, and whether new apps may still start using it. */
export interface CatalogMajor {
  image: string;
  retired: boolean;
}
/** One service in services.json: the env variable its URL is injected as, and its majors by number ("18"). */
export interface CatalogService {
  env: string;
  majors: Record<string, CatalogMajor>;
}
/** services.json, the catalog of backing services. checkCatalog() checks this shape when the module loads. */
export interface Catalog {
  about?: string;
  services: Record<string, CatalogService>;
}
/** One service a manifest uses, and its major. */
export interface ServiceUse {
  service: ServiceName;
  major: number;
}
/** A manifest, typed or parsed and not yet checked; only its services field is read. */
export type ManifestLike = { services?: unknown } | Record<string, unknown>;
/** The rules' verdict: messages that fail the change, and messages that hold it for a code owner. */
export interface RuleMessages {
  errors: string[];
  human: string[];
}

export const CATALOG = JSON.parse(readFileSync(new URL("./services.json", import.meta.url), "utf8")) as Catalog;
/** Every service the platform runs, in the order of the pod's sidecars. */
export const SERVICE_NAMES: ServiceName[] = ["postgres", "redis", "rabbitmq"];
const IMAGE = /^docker\.io\/library\/(postgres|redis|rabbitmq):[0-9][0-9a-z.-]*@sha256:[0-9a-f]{64}$/;
const ENV: Record<ServiceName, string> = { postgres: "DATABASE_URL", redis: "REDIS_URL", rabbitmq: "AMQP_URL" };

/** Problems with the catalog's shape ([] when it is sound). */
export function checkCatalog(catalog: Catalog = CATALOG): string[] {
  const problems: string[] = [];
  const services = catalog?.services;
  if (!services || typeof services !== "object" || Object.keys(services).join() !== SERVICE_NAMES.join()) {
    return [`services must be exactly ${SERVICE_NAMES.join(", ")}, in that order`];
  }
  for (const name of SERVICE_NAMES) {
    const entry = services[name];
    if (
      Object.keys(entry ?? {})
        .sort()
        .join() !== "env,majors"
    )
      problems.push(`${name}: must have env and majors only`);
    if (entry?.env !== ENV[name]) problems.push(`${name}.env: must be ${ENV[name]}`);
    const majors = Object.entries(entry?.majors ?? {});
    if (!majors.length) problems.push(`${name}.majors: at least one`);
    if (!majors.some(([, m]) => m?.retired === false)) problems.push(`${name}.majors: at least one that is not retired`);
    for (const [major, m] of majors) {
      if (!/^[1-9][0-9]?$/.test(major)) problems.push(`${name}.majors.${major}: a major is a number from 1 to 99`);
      if (
        Object.keys(m ?? {})
          .sort()
          .join() !== "image,retired" ||
        typeof m.retired !== "boolean"
      )
        problems.push(`${name}.majors.${major}: must be { image, retired }`);
      if (typeof m?.image !== "string" || !IMAGE.test(m.image) || !m.image.startsWith(`docker.io/library/${name}:${major}.`)) {
        problems.push(`${name}.majors.${major}.image: must be docker.io/library/${name}:${major}.<minor...>@sha256:<64 hex>`);
      }
    }
  }
  return problems;
}

{
  const problems = checkCatalog();
  if (problems.length) throw new Error(`manifest/services.json is not a valid catalog:\n  ${problems.join("\n  ")}`);
}

const entryOf = (service: string, major: number): CatalogMajor | null => CATALOG.services[service]?.majors?.[String(major)] ?? null;
/** The pinned image of a supported (or retired) major, or null. */
export const serviceImage = (service: string, major: number): string | null => entryOf(service, major)?.image ?? null;
export const isRetired = (service: string, major: number): boolean => entryOf(service, major)?.retired === true;
/** The majors of a service, as numbers, ascending. */
export const majorsOf = (service: string): number[] =>
  Object.keys(CATALOG.services[service]?.majors ?? {})
    .map(Number)
    .sort((a, b) => a - b);
/** The env variable a service's URL is injected as. */
export const envOf = (service: string): string => CATALOG.services[service].env;

/** [{ service, major }] of a manifest, in sidecar order; [] without services. */
export const servicesOf = (manifest: ManifestLike | null): ServiceUse[] =>
  manifest && typeof manifest.services === "object" && manifest.services !== null
    ? SERVICE_NAMES.filter((s) => Object.hasOwn(manifest.services as object, s)).map((service) => ({
        service,
        major: (manifest.services as Record<string, number>)[service],
      }))
    : [];

/** The services of a manifest that run a retired major (the reaper report lists them). */
export const retiredServices = (manifest: ManifestLike | null): ServiceUse[] => servicesOf(manifest).filter(({ service, major }) => isRetired(service, major));

/**
 * The gate's rules for a change of `services` from `old` (the manifest on main, or null for a new
 * app) to `now` (a manifest valid against the schema). Returns { errors, human } of plain messages.
 */
export function servicesRules(old: ManifestLike | null, now: ManifestLike): RuleMessages {
  const errors: string[] = [];
  const human: string[] = [];
  const before = new Map(servicesOf(old).map((s) => [s.service, s.major]));
  const after = new Map(servicesOf(now).map((s) => [s.service, s.major]));
  for (const [service, major] of after) {
    const was = before.get(service);
    if (!entryOf(service, major)) {
      errors.push(
        `services.${service}: ${major} is not a major the platform runs (supported: ${majorsOf(service)
          .filter((m) => !isRetired(service, m))
          .join(", ")})`,
      );
      continue;
    }
    if (isRetired(service, major) && was !== major) {
      errors.push(
        `services.${service}: ${major} is retired: no app may start using it; use ${majorsOf(service)
          .filter((m) => !isRetired(service, m))
          .join(" or ")}`,
      );
    }
    if (was === undefined || was === major) continue;
    if (service === "postgres") {
      if (Math.abs(major - was) !== 1) {
        errors.push(`services.postgres: from ${was} to ${major}: a Postgres major changes one step at a time`);
      } else if (major > was) {
        human.push(
          `services.postgres: upgrade from ${was} to ${major}: a code owner merges it and then runs the platform's upgrade; until then the app does not start`,
        );
      } else {
        human.push(
          `services.postgres: back from ${was} to ${major}: a code owner merges it and then runs the platform's rollback from the snapshot taken before the upgrade`,
        );
      }
    } else if (major < was) {
      errors.push(`services.${service}: from ${was} back to ${major}: an older major cannot read the newer one's data`);
    }
  }
  for (const [service] of before) {
    if (!after.has(service)) human.push(`services.${service}: removed: its data stays on the app's volume, unused; a code owner reviews it`);
  }
  return { errors, human };
}
