# Sourced by the platform's shell scripts: `config <key>` prints
# one value of the platform configuration through platform/render.ts --get, which reads
# $OFFMENU_CONFIG, else generator/platform.json. The caller sets repo_root first.
if [[ -n "${NODE:-}" ]]; then
  offmenu_node="$NODE"
elif command -v mise >/dev/null 2>&1; then
  offmenu_node="$(cd "$repo_root" && mise which node)"
else
  offmenu_node="$(command -v node)"
fi
config() { "$offmenu_node" "$repo_root/platform/render.ts" --get "$1"; }
# These scripts reach Google Cloud or a real cluster, so none runs with a local configuration (profile "local")
# or with the example one. A script made for the local profile sets OFFMENU_LOCAL_PROFILE_OK=1 first.
if [[ "${OFFMENU_LOCAL_PROFILE_OK:-}" != 1 ]]; then
  "$offmenu_node" "$repo_root/config/load.ts" --cloud "${0##*/}" || exit 2
fi
