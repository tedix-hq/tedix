---
summary: "How maintainers push to main and how the CLI and plugin are released"
read_when:
  - Pushing a maintainer commit to main
  - Releasing the Tedix CLI or plugin
  - Checking that a CLI release was published
title: "Releasing"
---

# Releasing

Only artifacts you install carry a version:

| Artifact           | Tag             | Version source                      |
| ------------------ | --------------- | ----------------------------------- |
| Tedix CLI          | `cli-vX.Y.Z`    | Release tag                         |
| Tedix plugin       | `plugin-vX.Y.Z` | `plugins/tedix/plugin.json`         |
| Source prereleases | `vX.Y.Z-beta.N` | A snapshot of `main` for evaluation |

The CLI and the plugin are versioned independently. Tedix Cloud services deploy
continuously from `main`; a deployment is identified by its commit SHA, which
the API reports on `/health`.

CLI releases are automatic. When a push to `main` passes its deploy gate and
`packages/cli/` or CLI changeset notes differ from the newest `cli-v` tag, the
private publisher tags that exact commit with the next patch version and
publishes it. Nobody cuts a release, opens a release Work Item, or pushes a
`cli-v` tag; the push guard refuses those tags. The version comes from the tag,
so a release needs no version commit or trailers. The planner is
`scripts/release/plan-cli-release.ts <certified-sha>`.

A user-visible CLI change records a note in `.changeset/` in the same commit.
Internal changes such as tests and refactors do not need a note:

```sh
bun changeset   # pick @tedix/cli and write one plain-language line
```

The public tag build checks that the exact source already passed main
certification, builds the standalone binaries, checks `--version` and attests
them; publication does not wait for it. The private operations
repository owns publication and its credentials. To verify publication, read
`https://downloads.tedix.dev/releases/X.Y.Z/manifest.json` and confirm
`https://downloads.tedix.dev/latest.json` names the released version and source.
On a supported standalone install, `tedix supervise` checks for a new
version every minute and supervised runners switch binaries between passes, so
a CLI change reaches a supervised Mac within about ten minutes of its push.

Canonical pushes read Tedix Work and the newest Attempt before validation and
again before sending refs. Every pushed commit must name an accepted Work
with an unexpired running Attempt matching its session and the authenticated
external-agent principal and current session. Detached runners can share a
push train across sessions when each authorizes its own single commit. Other
trains require the same session. Merge and bot commits have the same requirement.

Set `tedix.pushOrganization` and `tedix.pushWorkspace` in local Git config,
or supply `TEDIX_PUSH_ORGANIZATION` and `TEDIX_PUSH_WORKSPACE`. The guard runs
the installed CLI from the home directory with both selectors. Missing tools,
unavailable Tedix, incomplete responses and expired Attempts refuse the push.
It never starts or renews an Attempt. Release tags cannot be pushed, moved or
deleted from a checkout.

These are local hooks. GitHub direct writes, disabled hooks and private
publisher dispatches require separate hosted enforcement. A local receipt
does not prove those entry points enforce Tedix authorization.

The CLI publishes to `downloads.tedix.dev`: `latest.json` is the stable channel
and `beta.json` the beta channel, which alone receives prereleases. Each tagged
CLI build publishes a `SHA256SUMS` file and a GitHub build-provenance
attestation for every binary. A GitHub Release is created only for a
published version.

[tedix-hq/tedix-plugins](https://github.com/tedix-hq/tedix-plugins) is the
generated public plugin repository for every host. After tagging
`plugin-vX.Y.Z` here, rebuild it into a clone of that repository with
`bun run --cwd packages/cli plugin:repo <clone>`, commit, tag `vX.Y.Z` there,
and push. Then check out its `claude-directory` branch, rebuild it with
`bun run --cwd packages/cli plugin:repo --claude-directory <clone>`, commit and
push. The Claude plugin directory follows that branch. It holds only Markdown,
JSON and images, because the directory accepts code files only from verified
organizations, and its skills link to code starters on the `vX.Y.Z` tag.
The plugin's hooks run in the installed CLI;
[plugins/tedix/README.md](../../plugins/tedix/README.md) states the minimum CLI
version they need.

## Commit text

In commit subjects and bodies, descriptions, and code text, mention the external
coding app only when describing the native T3 integration. Describe other Tedix
features in their own terms.
