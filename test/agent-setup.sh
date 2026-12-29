#!/usr/bin/env bash
# Prepares an empty folder for a fresh Claude Code session that has only the offmenu MCP server
# and the offmenu skill. It writes <folder>/.mcp.json and <folder>/.claude/skills/offmenu/SKILL.md,
# prints the next steps and starts nothing: not Claude Code, not `offmenu up`. Safe to run again.
#
#   test/agent-setup.sh <folder outside this repository>
#
# OFFMENU_CONFIG names the laptop installation's configuration file; without it the file `up` writes is used
# (~/.local/state/offmenu-local/config.json). Exit 0: ready. Exit 1: the files are written but the installation does
# not exist yet (start it, then run Claude Code). Exit 2: bad usage.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/.." && pwd -P)"

if [[ $# -ne 1 || "$1" == -* ]]; then
  echo "usage: test/agent-setup.sh <folder outside this repository>" >&2
  exit 2
fi
made=0
[[ -d "$1" ]] || made=1
mkdir -p "$1"
folder="$(cd "$1" && pwd -P)"
refuse() {
  echo "agent-setup: $1" >&2
  if ((made)); then rmdir "$folder" 2>/dev/null || true; fi
  exit 2
}
if [[ "$folder" == "$repo_root" || "$folder" == "$repo_root"/* ]]; then refuse "$folder is inside this repository; give a folder outside it"; fi
if [[ "$folder" == "$HOME" || "$HOME" == "$folder"/* ]]; then refuse "give a folder for app folders, not the home folder or a folder that holds it"; fi

config="${OFFMENU_CONFIG:-$HOME/.local/state/offmenu-local/config.json}"
mise_bin="$(command -v mise || true)"
if [[ -z "$mise_bin" ]]; then
  echo "agent-setup: mise is not on PATH (docs/quickstart.md, \"What you need\")" >&2
  exit 2
fi

mkdir -p "$folder/.claude/skills/offmenu"
cp "$repo_root/skills/offmenu/SKILL.md" "$folder/.claude/skills/offmenu/SKILL.md"

# The server entry: mise puts the right Node, kubectl and kind on PATH; -C makes it read this checkout's mise.toml
# whatever folder Claude Code starts in.
"$mise_bin" -C "$repo_root" exec -- node -e '
  const fs = require("node:fs");
  const [file, mise, repo, workspace, config] = process.argv.slice(1);
  let doc = {};
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  doc.mcpServers = {
    ...(doc.mcpServers ?? {}),
    offmenu: {
      command: mise,
      args: ["-C", repo, "exec", "--", "node", `${repo}/cli/offmenu.ts`, "mcp", "--workspace", workspace],
      env: { OFFMENU_CONFIG: config },
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
' "$folder/.mcp.json" "$mise_bin" "$repo_root" "$folder" "$config"

echo "wrote $folder/.mcp.json"
echo "wrote $folder/.claude/skills/offmenu/SKILL.md"
echo
echo "The same server, added with the command line instead of the file (run it inside $folder):"
echo "  claude mcp add --env OFFMENU_CONFIG=$config --transport stdio --scope project offmenu -- $mise_bin -C $repo_root exec -- node $repo_root/cli/offmenu.ts mcp --workspace $folder"
echo

if [[ ! -f "$config" ]]; then
  echo "NOT READY: the laptop installation does not exist (no file $config)."
  echo "Start it first, in $repo_root:"
  echo "  cd $repo_root && mise exec -- node cli/offmenu.ts up"
  echo "Then run this script again, or go on with the steps below."
  ready=0
else
  echo "the laptop installation's configuration exists: $config"
  ready=1
fi
cat <<STEPS

Next steps:
  1. cd $folder
  2. Start Claude Code there:  claude
     Approve the project server "offmenu" when it asks (or run /mcp to see it). Tools appear as mcp__offmenu__*.
  3. Check the connection: /mcp shows "offmenu" connected with 6 tools. The skill "offmenu" is in the / menu.
  4. Ask:  build and deploy a small notes app
  5. Open http://offmenu.localhost/.offmenu/identity, choose alice@example.com, then open the URL the agent gives.
  6. When you are done:  cd $repo_root && mise exec -- node cli/offmenu.ts down
STEPS
((ready))
