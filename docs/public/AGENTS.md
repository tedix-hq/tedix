---
sidebar:
  order: 160
title: "AGENTS.md — Tedix Operating Manual"
topic: "Reference"
resource_type: reference
description: "Operating manual for coding agents working in the Tedix source repository."
summary: "Read-first rules and repo map for agents in the source repository"
read_when:
  - Operating a coding agent inside the Tedix repository
  - Looking for the scoped AGENTS.md files and hard policies
visibility: public
---

# Working on Tedix

Tedix is a platform for agents, apps, and work. It gives teams and AI agents
a shared place to coordinate projects, use tools, and keep results. Company
information, working instructions, tasks, and approvals stay together so
people can see what happened and what needs attention.
Read `README.md` for the introduction, `docs/public/index.md` for guides,
and `docs/public/release-status.md` for what is available today.

## Before you edit

- Before editing, find the matching Tedix Work Item and obtain an admitted
  Attempt under this session's verified executor identity. Use the authenticated
  MCP connection or a compatible CLI workflow; `tedix work start <id>` is the
  CLI example, not a requirement to choose that surface. Post progress, blockers,
  and results there. Never invent identity or inherit another session's Attempt.
  File follow-ups as Work Items, not GitHub issues or pull requests.
- Run `git worktree list`. Reuse your own worktree or create one under
  `.worktrees/` or a harness-managed location. Never use another session's
  checkout or create a sibling clone. Keep unrelated work intact.
- Read the nearest `AGENTS.md`, the code that calls what you are changing,
  and its tests. Current code and contracts take priority over prose; fix
  stale instructions when you find them.
- Before each patch, re-read the exact lines it replaces. Do not copy context
  from memory or an earlier edit: a formatter may have changed it. Keep
  Markdown line breaks as the file has them.

## Choose tools for the task

Prefer the authenticated Tedix MCP connection for remote Tedix operations,
including Work reads and engineering coordination, when it supports the required
executor identity and scopes. A source checkout or an available CLI profile does
not select the execution surface. See the packaged `tedix-session-guide` skill
and its Work lifecycle reference for identity, admission and settlement.

Use the Tedix CLI for local installation, hooks, directory bindings,
supervisor/dispatcher operations, or workflows that depend on CLI-managed
credentials and Attempt state. Local file edits, tests and Git use local tools;
they do not inherently require the Tedix CLI. Keep Attempt lifecycle operations
on the admitted identity and compatible surface; do not switch between MCP and
CLI unless their session and fence handling are verified compatible. Never
reconstruct a CLI Attempt cache by hand. A denied scope needs the normal access
path, not a different surface to evade the denial.

For authorized production Worker timings and errors, use `bun run logs --
--service tedix-api --needle os_output_sheet_range_saved --since 20m` from this
checkout. Use `--gateway` for grant, session, approval, execution-record and audit
timings, or `--trace <id>` to follow a Cloudflare trace. This uses the existing
local `cf` login and account selection; see the runner guidance in
`docs/public/agent-guide.md#worker-logs`.

## Explain things plainly

Use familiar words and concrete examples in product text and public guides.
Explain what someone can do, how it works, and what they need to do next.
Use `README.md` as the starting point for Tedix's description and audience:
developers using AI, teams with recurring work, organizations sharing
guidelines, and developers building agents and apps.

Say “platform for agents, apps, and work” when introducing Tedix. Use “agent”
consistently; explain it as an AI assistant that can carry out tasks using
tools when readers need a definition. Describe how people and agents share
project information, tasks, and results under the organization's access rules.
Explain approvals and work history in terms of what people can review and
control. Do not promise that a completed task proves its result is correct.

Avoid labels such as “AI workers”, “long-lived”, and “cognitive system”.
Keep implementation details in developer references. Preserve exact commands
and API names where readers need them.

## Run it locally

Run `bun run-local` from the root. It needs no login and makes no model calls
by default. See `docs/public/getting-started.md` for options.
For screen-only changes, `bun run --cwd apps/os dev` uses sample data.
Local tests do not prove that Tedix Cloud works or that a change is deployed.

## Find the code

| You are changing         | Area             | Read first                                                                                |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------------- |
| Screens and interactions | Tedix OS         | `apps/os/README.md`, `apps/os/AGENTS.md`, then `apps/os/src/routes/`                      |
| API                      | API              | `apps/api/AGENTS.md`, `packages/api-contract/src/contracts/`, `apps/api/src/rpc/routers/` |
| Stored data              | Database         | `packages/db/AGENTS.md`, then `src/schema-pg/tables/` and the `src/queries/` modules      |
| Tedi execution           | Tedi runtime     | `apps/tedi-runtime/AGENTS.md`, `apps/tedi-runtime/src/do.ts`, and nearby modules          |
| MCP tools                | MCP and gateway  | `apps/mcp/AGENTS.md`, `apps/mcp/src/mcp/handler.ts`, `packages/db/src/schema/tools.ts`    |
| Command-line tool        | CLI and plugins  | `packages/cli/README.md` and the command's implementation                                 |
| Factories and schedules  | Work and runners | `docs/public/build-operate-tune-factory.md`, then the relevant API, runtime, or CLI code  |

An area is a standing part of the work with one owner and a goal.
`docs/public/how-work-is-organized.md` lists every area with its code paths.

## Give agents access to product actions

When adding or changing a user action, make the same outcome available to the
workspace agent and a named tedi through the existing authorized operation.
Check discovery, execution and the resulting state for both. A button or an
MCP listing alone does not establish chat access. Preserve organization,
workspace, actor, approval, read-only and audit rules. Never expose a raw API
client to model code. For steps requiring a person, such as sign-in, consent
or approving the agent's own request, let the agent prepare the action and
direct the person to the exact control. Record exceptions and remaining
verification on the Work Item.

Use `bun scripts/report-agent-access.ts` to compare OS and Desktop contract
references, chat methods and curated tools. Check dynamic dispatch, local
controls and live permissions separately.

## Keep these code rules

- When replacing a path, migrate its data and remove the old path, fallback
  and flag in the same change. Check the live result now if you can; wait only
  for an event that hasn't happened yet. Get the data owner's approval before
  deleting production data.
- Use `db.batch()`, not `db.transaction()`. A batch is one transaction in one
  round trip on Postgres, and Cloudflare D1 rejects `BEGIN` (error 7500).
- Give every selected column a unique output name. D1 batch results and raw
  object rows silently merge duplicate names before Drizzle maps them;
  `bun run lint:d1` checks this.
- Keep oRPC contracts in `packages/api-contract/src/contracts/` and schemas in
  `packages/api-contract/src/schemas/`, never inline in routers. Import them
  through direct `@tedix/api-contract/...` paths.
- Use direct imports; do not add barrel files or re-export facades. Database
  access belongs in `@tedix/db/queries/<domain>`, never inline Drizzle queries
  in routers, jobs, services, or workflows. `scripts/lint-db-access.ts` checks this.
- Keep organization-specific tools, widgets, permissions, policies, and
  schedules in database rows and versioned assets. TypeScript supplies the shared
  code that runs and checks them; do not hardcode per-tenant behavior.
- Name MCP tools with a verb first in snake_case: `list_skills`, `read_skill`,
  `run_skill_workflow`. A product prefix such as `gmail_send` is allowed to
  distinguish products. Internal oRPC keys keep their `{noun}.{verb}` shape.
- Regenerate `worker-configuration.d.ts` with `bun run types:generate`; never
  edit it by hand. Worker config is `cloudflare.config.ts` or `wrangler.jsonc`,
  never `.toml`.

## Check your change

Start with the Work Item outcome. Choose the cheapest check that can show
whether the changed behavior works: read the relevant code and contract,
use the applicable static checks, or exercise the changed path directly.

- In Vite+ workspaces, import test APIs from `"vite-plus/test"`, not `"vitest"`.
  `scripts/check-package-exports.ts` enforces this in `lint:repo`.
- Add a test only when you can name a consequential failure it would catch,
  why existing checks miss it, and why the recurring cost is justified.
  Use the smallest layer that can reproduce the failure. Unit, integration,
  and end-to-end tests are options, not a checklist.
- Prefer a focused case in a relevant existing test file. Add a file, fixture
  matrix, or CI gate only when it buys distinct coverage that is worth keeping.
- When editing nearby tests, remove duplicates, obsolete cases, and
  assertions that only mirror code, copy, configuration, or the Work Item.
  Keep coverage of consequential failures, including access control, data
  loss, and unsafe state transitions.
- Run the smallest check that answers the question. Full suites are available
  on demand. Docs and routine reversible edits generally need no test cases.

| Command                                | What it checks                                                       |
| -------------------------------------- | -------------------------------------------------------------------- |
| `bun run --cwd <workspace> type-check` | TypeScript source                                                    |
| `bun run --cwd <workspace> test:run`   | Workspace suite on demand; use the workspace runner for Worker tests |
| `bun run types:check`                  | Generated Worker bindings; fix with `bun run types:generate`         |
| `bun run lint:repo`                    | Rules about where code belongs                                       |
| `bun run docs:public:check`            | Public docs and agent-guide references                               |
| `bun run scan:secrets`                 | Secrets in public source                                             |

The pre-push hook selects relevant checks. Do not weaken a failing check.
Report what ran and what remains unverified. Passing tests, completing a
Work Item, pushing a commit, and deploying a change are separate results.

To review a change, yours or another session's, follow
[REVIEW.md](https://github.com/tedix-hq/tedix/blob/main/REVIEW.md): what to check first, the rules each check enforces,
and what not to flag.

## Commit and finish

Run `bun run format <changed files>` before committing. Maintainers commit
directly to `main` after validation; agents never create GitHub issues or pull
requests. GitHub issues are for outside contributors; see `CONTRIBUTING.md`.
Every commit must end with `Work-Item: <uuid>`.

Push with `bun run push`. It queues behind other sessions on this machine,
rebases onto `origin/main`, runs the pre-push checks, and retries if main moves.

A tedi's cloud computer cannot push to this repository. It commits and runs
`git push origin HEAD:main` once; the refused push saves the commit on the Work
Item. Where the operator has switched cloud publishing on and the organization
lets tedis work on their own, Tedix checks that commit on a separate, throwaway
computer and publishes it without a person. Commits that touch a protected path
or `scripts/`, fail a check, or no longer match their Work go to a Mac runner,
as every saved commit does while cloud publishing is off.

A user-visible CLI change needs a changeset (`bun changeset`) in the same
commit. Do not bump the CLI version, edit its `CHANGELOG.md`, or tag a release.
CI cuts CLI releases from certified `main`; see `docs/engineering/releasing.md`.

Service releases (API, OS, MCP, tedi runtime and docs) and CLI releases start
by themselves from green `main`, so do not request one or wait for one: report
`landed_unverified` and name what the check should read live. Desktop app
releases are cut separately; name the commit on the release Work.

After pushing or abandoning a change, remove your worktree and scratch files.
Never remove a worktree used by a live session. Follow
`.agents/skills/worktree-closeout/SKILL.md`. `bun run worktree:gc` lists
worktrees; `--apply` removes only merged, clean, idle ones.

## Use live services only when authorized

A checkout gives no access to a live organization. For authorized live work,
read `docs/public/agent-guide.md`, verify the connection's account, organization
and scopes (CLI example: `tedix -w <profile> auth status`), and discover the exact
tool and input schema before calling it. Sign-in, consent, MFA, and
required human presence belong to the person. Other approvals go to the
designated approver.

This repository contains product source and example configuration. Tedix
Cloud releases use the private ops repository, which owns live configuration,
credentials, and deployment. Do not deploy Tedix Cloud from this checkout.
A source checkout is not permission to operate it.

Keep live account, database, organization, and resource IDs, secret references,
and private runbooks out of this repository. Use placeholders in checked-in
Worker configs and fictional tenants in tests. Never commit credentials,
customer data, real `.env` files, or `.dev.vars`. `.env.example` lists key
names and placeholders only.

If you change a deployable `wrangler.jsonc` or `cloudflare.config.ts`, first
validate the matching private ops overlay against that exact product config
and land it in ops. Before pushing here, add one trailer per changed config:
`Ops-Overlay: <full ops commit SHA> <config path>`. The pre-push gate checks the
reference offline; Ship checks compatibility.

Deploying to your own Cloudflare account is experimental. Only do it when
deployment is the task, following `docs/public/installation-manifests.md` and
`docs/public/self-hosted-boundary.md`.
