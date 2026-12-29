# examples/quickstart

The manifests the local profile uses. `apps/` is the default `--apps` of `deploy`, `status`, `publish` and `log` when the
configuration is a local one. The owners are at `@example.com`, the owner domain of the local template.

| Manifest | What it is | Access | How it is deployed |
| --- | --- | --- | --- |
| `apps/portal.yaml` | App #0, the portal | everyone | `offmenu up` (step 11) |
| `apps/site.yaml` | The static sample, `examples/quickstart/site` | everyone | `offmenu deploy site --dist examples/quickstart/site` |
| `apps/notes.yaml` | The SQLite sample, `platform/sqlite/test/notes` | group `team-a` | `offmenu deploy notes --context platform/sqlite/test/notes` |
