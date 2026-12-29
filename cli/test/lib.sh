# Helpers shared by cli/test/local-deploy.sh and test/quickstart.sh. Source it after setting repo_root, work, PORT,
# REGISTRY_PORT and SUFFIX (":<port>" when the laptop port is not 80, else empty). It sets the names of the local
# profile, which are fixed by the configuration (examples/config/local.json) and by `offmenu up`.

STATE="$HOME/.local/state/offmenu-local"
KCFG="$STATE/kubeconfig"
CTX=kind-offmenu-local
CLUSTER=offmenu-local
REGISTRY=offmenu-local-registry

offmenu() { mise exec -- node cli/offmenu.ts "$@"; }
k() { mise exec -- kubectl --kubeconfig "$KCFG" --context "$CTX" "$@"; }
step() { printf '\n== %s\n' "$*"; }
pass=0
check() { # check <description> <command...>: passes when the command succeeds
  local what="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "PASS  $what"
  else
    echo "FAIL  $what"
    exit 1
  fi
}

clean() { # nothing of the local profile exists
  [[ -z "$(docker ps -aq --filter "label=io.x-k8s.kind.cluster=$CLUSTER")" ]] &&
    ! docker inspect --type container "$REGISTRY" >/dev/null 2>&1 &&
    [[ ! -e "$STATE" ]]
}
show_clean() {
  echo "kind get clusters: $(mise exec -- kind get clusters 2>&1 | tr '\n' ' ')"
  echo "docker ps -a --filter label=dev.offmenu.install: $(docker ps -a --filter label=dev.offmenu.install --format '{{.Names}}' | tr '\n' ' ')(end)"
  echo "docker ps -a --filter label=io.x-k8s.kind.cluster=$CLUSTER: $(docker ps -a --filter "label=io.x-k8s.kind.cluster=$CLUSTER" --format '{{.Names}}' | tr '\n' ' ')(end)"
  echo "docker images offmenu tags of this installation: $(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E "^127\.0\.0\.1:$REGISTRY_PORT/" | tr '\n' ' ')(end)"
  echo "state folder: $(ls -d "$STATE" 2>&1)"
}

# A request to 127.0.0.1:<port> with the app's Host header, as <who> (alice, bob or none): prints "<body> [<status>]".
visit() { # visit <who> <app> <path> [curl args...]
  local who="$1" app="$2" path="$3"
  shift 3
  local jar=()
  [[ "$who" == none ]] || jar=(-b "$work/$who.jar")
  curl -s -m 15 "${jar[@]}" -H "Host: $app.offmenu.localhost$SUFFIX" -w ' [%{http_code}]' "$@" "http://127.0.0.1:$PORT$path"
}
status_of() { visit "$@" | sed -nE 's/.*\[([0-9]{3})\]$/\1/p' | tail -1; }
login() { # login <user> <groups> <name>: the stand-in's POST, then the cookie jar
  curl -s -o /dev/null -m 15 -c "$work/$3.jar" -H "Host: offmenu.localhost$SUFFIX" -H "Origin: http://offmenu.localhost$SUFFIX" \
    -d "user=$1" -d "groups=$2" "http://127.0.0.1:$PORT/.offmenu/identity"
}
contains() { [[ "$1" == *"$2"* ]]; }
lacks() { [[ "$1" != *"$2"* ]]; }
wait_for() { # wait_for <seconds> <command...>: polls every 2 s
  local limit="$1" until
  shift
  until=$(($(date +%s) + limit))
  while (($(date +%s) < until)); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
