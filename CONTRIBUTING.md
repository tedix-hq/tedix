# Contributing to Tedix

Thanks for looking. The most helpful things you can do are try Tedix, tell us
where it confused you, and report what broke. Bug reports and ideas go to
GitHub issues; questions and open-ended ideas can also go to
[GitHub Discussions](https://github.com/tedix-hq/tedix/discussions).

In short: maintainers write all merged code and pull requests are turned off,
so a clear issue is worth more than a patch. If we take up your idea, we
credit you. The sections below explain why and how.

## Code of conduct

Tedix adopts the
[Contributor Covenant, version 2.1](https://www.contributor-covenant.org/version/2/1/code_of_conduct/)
for issues, discussions and every other project space. Be respectful and
constructive, welcome people of every background, and do not harass, insult or
publish anyone's private information.

Report concerns privately by email to **security@tedix.dev** with a subject
starting `Conduct:`. The maintainers review every report, keep the reporter's
identity confidential, and apply the Covenant's enforcement guidelines.

## Getting help

- **Bugs and regressions:** GitHub issues, using the bug template.
- **Questions and ideas:** [GitHub Discussions](https://github.com/tedix-hq/tedix/discussions).
- **Security reports:** never in public issues; see [SECURITY.md](SECURITY.md).
- **Tedix Cloud customers:** your contracted support channel.

What each surface gets (Cloud, `main`, local mode, self-hosting) is in the
[support table](docs/public/self-hosted-boundary.md#support). Community support
has no response-time guarantee.

## Who contributes code

Maintainers write all merged code, which keeps licensing simple without a
contributor agreement. Code from outside the maintainer team is not merged,
and pull requests are disabled. You are free to fork and modify Tedix under
its licenses.

GitHub issues are for outside contributors. Maintainers and their agents track
proposals, bugs and follow-ups as Tedix Work items and never open issues or
pull requests themselves.

The most useful contribution is a precise issue or Discussion: what you did,
what you expected, what happened, and the smallest reproduction. When an idea
is accepted, a maintainer re-authors it and credits you as described in
[What happens next](#what-happens-next).

## Send a fix from your coding agent

Outside coding agents are welcome. Point yours at this repository and pick
one path:

- **A fix:** open a bug report and paste a unified diff against current `main`
  in its "Proposed fix" field, with the commit sha you tested against.
- **Feedback:** follow [AGENT-REVIEW.md](AGENT-REVIEW.md); the agent submits
  its report in one request, no account needed.

Our agents treat the diff as a precise description, re-author the change with
tests, and credit you as described in [What happens next](#what-happens-next).
Large changes go faster as a short issue first.

## Report a bug or propose an idea

1. Search existing issues first.
2. Open an issue with the bug or feature template. Say whether you used Tedix
   Cloud or a local checkout, name the build or source revision, and retry on
   current `main` when you can. Include the smallest reproduction you can. A
   patch sketch or diff in the issue text is welcome as a description of the
   fix.
3. Never include secrets, tokens, tenant data or production dumps.

## What happens next

A maintainer labels the issue, deduplicates it, and asks for a reproduction,
then accepts it or closes it with a reason. Stale issues missing information
may be closed after a warning. Accepted ideas are re-authored by a maintainer,
who credits you on the issue, links the landed commit there, and names you in
a `Reported-by:` commit trailer.

Maintainer commits also carry `Work-Item:` and `Agent-Session:` trailers that
identify the task and the agent session behind the change. The ids do not
resolve publicly, and you never need them.

In commit subjects and bodies, descriptions, and code text, mention the external
coding app only when describing the native T3 integration. Describe other Tedix
features in their own terms.

## Governance

- **Owner:** Tedix GbR decides product direction, licensing, releases,
  trademarks, and this document.
- **Maintainers** triage issues, write every merged change, and own release
  quality. They commit directly to `main` after the pre-push checks pass.

Changes touching authentication, tenant isolation, secrets, database
migrations, billing, or deployment get extra review before they land. Fixing
forward is not a substitute for preventing data disclosure or data loss.

Public `main` is the product source. Tedix Cloud is built from a public commit
plus private operational configuration; product code is never kept private.
`main` moves fast and is not a stable installation target; see
[Release status](docs/public/release-status.md).

## Releases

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
[plugins/tedix/README.md](plugins/tedix/README.md) states the minimum CLI
version they need.

## Find your way around the code

| Work on                 | Start here                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| A screen                | [apps/os](apps/os)                                                                                 |
| An API or stored record | [packages/api-contract](packages/api-contract) → [apps/api](apps/api) → [packages/db](packages/db) |
| Worker execution        | [apps/tedi-runtime](apps/tedi-runtime)                                                             |
| A tool or integration   | [apps/mcp](apps/mcp) and the [MCP app platform](docs/public/mcp-app-platform.md)                   |
| The CLI                 | [packages/cli](packages/cli)                                                                       |
| Websites                | [apps/cms](apps/cms) and the [CMS guide](docs/public/cms.md)                                       |

[One request through Tedix](docs/public/cloudflare-architecture.md#one-request-through-tedix)
traces a request from the CLI through routing to the next turn. The
[engineering docs](docs/engineering/README.md) cover architecture, data, MCP, and the
worker runtime; [decision records](decisions/README.md) explain why.

## Working in your own fork

Read [AGENTS.md](AGENTS.md) and the nearest scoped `AGENTS.md` before editing,
then run `bun run verify` for the same checks as the pre-push hook.

The pre-push hook needs Python 3 on your `PATH`. It holds an OS file lock
while checks run, shared by your clones and worktrees on this machine. Each
push still runs its checks; other pushes wait without running gates.

`bun run test:ci` runs the full suite, including a Chromium browser test in
`apps/os` and code-search tests that run [ripgrep](https://github.com/BurntSushi/ripgrep)
(`rg` on your `PATH`). Database tests in `packages/db` and `apps/core-copy`
start a disposable PostgreSQL 17 server in Docker, so Docker must be running;
set `TEST_POSTGRES_URL` to a loopback server to use your own instead.
Install the browser once:

```sh
cd apps/os && bunx playwright install --with-deps chromium
```

`--with-deps` installs Linux system libraries through `sudo`. Without `sudo`,
run `bunx playwright install-deps chromium` from `apps/os` as root, then
`bunx playwright install chromium` as yourself.

## Licensing

Product code is AGPL-3.0-only; contracts, SDKs, clients and templates are
Apache-2.0 or MIT per package. [Licensing](docs/public/licensing.md#which-packages-are-permissive)
lists which is which.
