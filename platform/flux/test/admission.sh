#!/usr/bin/env bash
# Admission test for Submits every case in admission/allow and admission/deny as the
# Flux applier (--as=system:serviceaccount:flux-system:offmenu-applier), with SERVER-SIDE DRY RUN
# ONLY. The API server runs RBAC and admission (admission/policy.yaml) and stores nothing.
#
#   test/admission.sh --context <ctx containing cluster.context>
#
# Each case file starts with:
#   # op: create | apply | delete    how it is submitted (all with --dry-run=server)
#   # needs: none | static-test | notes | portal | tier1-test | notes-pv1
#                                    "static-test": needs namespace static-test created by Flux
#                                    (the static test app, apps/static-test.yaml; the plain-app
#                                    cases ran in the throwaway app hello until it was removed);
#                                    "notes": namespace notes, the sqlite test
#                                    app; "portal": namespace
#                                    portal, app #0; "tier1-test":
#                                    namespace tier1-test, the tier 1 test app with its tier
#                                    label; "notes-pv1": the
#                                    preview namespace notes-pv1 with preview-of: notes (written by previews-cases.ts); skipped, not failed,
#                                    while it does not exist
#   # expect: allow | [rule] | forbidden | protected (refused by the API server itself)
#   # as: applier | index             optional: who submits it, the applier (the default) or the
#                                    per-app layout's index, flux-system/offmenu-index (policy offmenu-index)
# A case file may say @STATIC_IMAGE@ for the static image; it is replaced by the
# staticImage variable of ../admission/policy.yaml, so the cases follow the pinned digest. The tier 1
# cases are written from the generator by tier1-cases.ts; rerun it after a change.
#                                    allow: accepted; [rule]: denied by the policy with a message
#                                    naming that rule; forbidden: denied by RBAC
# Needs: the policy, its binding and ../applier.yaml applied; your user may impersonate
# (roles/container.admin does). Exits non-zero if any case does not behave as expected.
set -euo pipefail

APPLIER=system:serviceaccount:flux-system:offmenu-applier
INDEX=system:serviceaccount:flux-system:offmenu-index

usage() {
  echo "usage: $0 --context <context containing cluster.context>" >&2
  exit 2
}
ctx=""
while (($#)); do
  case "$1" in
    --context) [[ $# -ge 2 ]] || usage; ctx="$2"; shift 2 ;;
    --context=*) ctx="${1#--context=}"; shift ;;
    -h | --help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done
[[ -n "$ctx" ]] || { echo "refusing: --context is required" >&2; exit 2; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# local-kind.sh runs a copy of this script from a temporary folder and sets OFFMENU_REPO_ROOT.
repo_root="${OFFMENU_REPO_ROOT:-$(cd "$here/../../.." && pwd)}"
source "$repo_root/platform/config.sh"
cluster_context="$(config cluster.context)"
[[ "$ctx" == *"$cluster_context"* ]] || { echo "refusing: context '$ctx' does not contain '$cluster_context' (cluster.context)" >&2; exit 2; }
if [[ -n "${KUBECTL:-}" ]]; then
  kubectl_bin="$KUBECTL"
elif command -v mise >/dev/null 2>&1; then
  kubectl_bin="$(cd "$repo_root" && mise which kubectl)"
else
  kubectl_bin="$(command -v kubectl)"
fi
k() { "$kubectl_bin" --context "$ctx" --request-timeout=30s "$@"; }

k config get-contexts "$ctx" >/dev/null 2>&1 || { echo "refusing: context '$ctx' not in kubeconfig" >&2; exit 2; }

# The only way this script talks to the API server as the applier. Every call carries
# --dry-run=server; nothing else is ever sent.
submit() {
  local op="$1" file="$2" user="${3:-$APPLIER}"
  case "$op" in
    create) k create --dry-run=server --as="$user" -f "$file" 2>&1 ;;
    apply) k apply --server-side --force-conflicts --field-manager=offmenu-admission-test \
      --dry-run=server --as="$user" -f "$file" 2>&1 ;;
    delete) k delete --dry-run=server --wait=false --as="$user" -f "$file" 2>&1 ;;
    *) echo "bad op '$op' in $file"; return 2 ;;
  esac
}

header() { sed -n "s/^# $1: //p" "$2" | head -1; }

static_image="$(sed -n "/- name: staticImage/{n;s/.*\"'\(.*\)'\"/\1/p;}" "$here/../admission/policy.yaml")"
registry="$(config registry)"
tier_label="$(config annotationPrefix)tier"
preview_of="$(config annotationPrefix)preview-of"
[[ "$static_image" == "$registry"/static-base@sha256:* ]] || { echo "cannot read staticImage from the policy (expected one in $registry)" >&2; exit 2; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# The case as submitted: @STATIC_IMAGE@ replaced.
prepared() {
  local out="$work/$(basename "$(dirname "$1")")-$(basename "$1")"
  sed "s|@STATIC_IMAGE@|$static_image|g" "$1" >"$out"
  printf '%s' "$out"
}

echo "== preflight (context $ctx)"
k get validatingadmissionpolicy offmenu-applier >/dev/null
k get validatingadmissionpolicybinding offmenu-applier >/dev/null
k -n flux-system get serviceaccount offmenu-applier >/dev/null
flux_ns() { # Flux-created in either layout: offmenu-apps or the app's own offmenu-app-<name>
  local owner
  owner="$(k get namespace "$1" -o jsonpath='{.metadata.labels.kustomize\.toolkit\.fluxcd\.io/name}' 2>/dev/null || true)"
  if [[ "$owner" == offmenu-apps || "$owner" == "offmenu-app-$1" ]]; then
    echo present
  else
    echo absent
  fi
}
preview_ns() {
  if [[ "$(flux_ns "$1")" == present && "$(k get namespace "$1" -o jsonpath="{.metadata.annotations.${preview_of//./\\.}}" 2>/dev/null)" == "${1%-pv[1-5]}" ]]; then
    echo present
  else
    echo absent
  fi
}
tier1_ns() {
  if [[ "$(flux_ns "$1")" == present && "$(k get namespace "$1" -o jsonpath="{.metadata.labels.${tier_label//./\\.}}" 2>/dev/null)" == 1 ]]; then
    echo present
  else
    echo absent
  fi
}
static_test="$(flux_ns static-test)" notes="$(flux_ns notes)" portal="$(flux_ns portal)" tier1_test="$(tier1_ns tier1-test)" notes_pv1="$(preview_ns notes-pv1)"
echo "namespace static-test created by Flux: $static_test; namespace notes: $notes; namespace portal: $portal; tier 1 namespace tier1-test: $tier1_test; preview namespace notes-pv1: $notes_pv1"

pass=0 fail=0 skip=0
for file in "$here"/admission/allow/*.yaml "$here"/admission/deny/*.yaml; do
  name="$(basename "$(dirname "$file")")/$(basename "$file" .yaml)"
  op="$(header op "$file")" needs="$(header needs "$file")" expect="$(header expect "$file")" as="$(header as "$file")"
  user="$APPLIER" policy=offmenu-applier
  if [[ "$as" == index ]]; then user="$INDEX" policy=offmenu-index; elif [[ -n "$as" && "$as" != applier ]]; then echo "bad as '$as' in $file" >&2; exit 2; fi
  if [[ ("$needs" == static-test && "$static_test" != present) || ("$needs" == notes && "$notes" != present) ||
    ("$needs" == portal && "$portal" != present) || ("$needs" == tier1-test && "$tier1_test" != present) ||
    ("$needs" == notes-pv1 && "$notes_pv1" != present) ]]; then
    printf 'SKIP  %s (needs namespace %s)\n' "$name" "$needs"
    skip=$((skip + 1))
    continue
  fi
  rc=0
  out="$(submit "$op" "$(prepared "$file")" "$user")" || rc=$?
  ok=0
  case "$expect" in
    allow) [[ $rc == 0 ]] && ok=1 ;;
    forbidden) [[ $rc != 0 && "$out" == *"is forbidden"* && "$out" == *"cannot "* ]] && ok=1 ;;
    protected) [[ $rc != 0 && "$out" == *"may not be deleted"* ]] && ok=1 ;;
    \[*\]) [[ $rc != 0 && "$out" == *"ValidatingAdmissionPolicy '$policy'"* && "$out" == *"$expect"* ]] && ok=1 ;;
    *) out="bad expect '$expect'" ;;
  esac
  if [[ $ok == 1 ]]; then
    printf 'PASS  %-50s %s\n' "$name" "$expect"
    pass=$((pass + 1))
  else
    printf 'FAIL  %-50s expected %s (exit %s)\n      %s\n' "$name" "$expect" "$rc" "$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-400)"
    fail=$((fail + 1))
  fi
done
echo "RESULT: $pass passed, $fail failed, $skip skipped"
[[ $fail == 0 ]]
