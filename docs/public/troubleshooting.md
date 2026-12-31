---
sidebar:
  order: 15
title: "Troubleshoot Tedix connections and tedi runs"
topic: "Troubleshooting"
resource_type: troubleshooting
description: "Find the cause of CLI, connection, Work Item, and tedi-run problems, then fix and verify them."
summary: "Troubleshooting for the Tedix CLI, first Cloud connection, Work Item starts, tedi results, approvals, and failed runs"
read_when:
  - A Tedix CLI command, Cloud connection, or tedi run does not finish as expected
  - A runner has not picked up a Work Item
  - Finding a tedi result or deciding whether a failed run can be retried
  - Collecting safe evidence for managed support or a public issue
visibility: public
---

<a id="troubleshoot-tedix-connections-and-worker-runs"></a>

# Troubleshoot Tedix connections and tedi runs

Start with the exact symptom you can see. Do not submit a
duplicate tedi task while its original Home run may still be active.

For the complete setup and task context, use [First connection to Tedix
Cloud](./learning-paths/first-connection.md) and [Give an agent a task and find its
result](./learning-paths/first-worker.md).

## Install and start the CLI

### `tedix: command not found`

**Cause:** The current shell has not loaded the installer's `PATH` change, or
the install directory is absent from `PATH`.

**Fix:** Open a new terminal. If the command is still missing, follow the
[CLI PATH recovery](./cli.md#troubleshooting).

**Verify:** Both commands print an installed path and version:

```bash
command -v tedix
tedix --version
```

### `install directory is not writable`

**Cause:** The selected install directory cannot be written by the current
user.

**Fix:** If the default directory was previously created with `sudo`, run the
ownership command printed by the installer. Otherwise, choose a writable
directory with `TEDIX_INSTALL_DIR`. The [CLI troubleshooting
section](./cli.md#troubleshooting) has the full installer guidance.

**Verify:** Run `command -v tedix` and `tedix --version` after installation.

## Plugin and connector problems

These apply to Tedix in Claude, Claude Code, Codex and the ChatGPT desktop app.
[Use Tedix in ChatGPT, Codex and Claude](./learning-paths/first-plugin.md#if-it-does-not-work)
has the full recovery steps for the first three.

### The assistant does not know Tedix

**Cause:** The plugin or connector is not enabled in this chat.

**Fix:** Enable it in the host, then start a new chat; an open chat does not
pick up a new plugin.

### `Not logged in` or an authorization error in the host

**Cause:** The host has no Tedix sign-in yet.

**Fix:** Sign in through that host: `/mcp` in Claude Code,
`codex mcp login tedix` in Codex, or the connector's sign-in in Claude.

### The organization is missing when signing in from the host

**Cause:** Cloud access and organization membership are separate.

**Fix:** Ask the inviter to confirm membership; see
[the organization is missing in the browser](#the-organization-is-missing-in-the-browser).

### CLI login works but the host says not logged in

**Cause:** The CLI's stored login and the host's Tedix sign-in are separate
credentials; `tedix login` does not sign in the host, and the host's sign-in
does not create a CLI profile.

**Fix:** Sign in through the host itself: `/mcp` in Claude Code,
`codex mcp login tedix` in Codex, or the Tedix connector in Claude.

**Verify:** `/mcp` shows the Tedix server as connected, `codex mcp list` shows
`tedix`, or Claude's connector offers Tedix, and "Connect my Tedix account"
names your account and organization.

### `403 human_mcp_grant_invalid` with a reason

**Cause:** The sign-in this CLI profile or host presents no longer matches an
active consent grant; the reason names why, for example the grant was revoked
or its organizations or scopes changed. Signing in on another computer or host
does not cause this: every consent keeps its own grant.

**Fix:** For the CLI, run `tedix login ORG_SLUG` again for that profile and
complete consent. For a plugin or connector, sign in again through that host:
`/mcp` in Claude Code, `codex mcp login tedix` in Codex, or the connector's
sign-in in Claude.

**Verify:** `tedix -w CLI_PROFILE auth status` reports `selected source:
stored-login`, or the host shows Tedix as connected, and a read-only call
succeeds.

### `503 human_mcp_grant_unavailable`

**Cause:** The gateway could not check the consent grant right now. This is
transient; the grant itself is not wrong.

**Fix:** Wait for the `Retry-After` period in the response, then repeat the
call. Nothing needs to be reconfigured or signed in again.

**Verify:** The same call succeeds on retry. If it keeps returning `503`, escalate
as described in [Escalate without exposing tenant data](#escalate-without-exposing-tenant-data).

## Make the first Cloud connection

### The organization is missing in the browser

**Cause:** Cloud beta admission and organization membership are separate. The
signed-in person may not yet be a member of the intended organization.

**Fix:** Ask the inviter to confirm membership. Tedix Cloud is an invited
beta; without access, request it through the
[contact page](https://tedix.dev/contact/) and wait for beta admission. Then
run `tedix login` again. Do not use a credential from another person.

**Verify:** The browser flow lists the intended organization and the terminal
reports a saved CLI profile after consent.

### `auth status` names the wrong profile or gateway

**Cause:** The CLI selected a different saved profile.

**Fix:** List the saved profiles and inspect the intended one:

```bash
tedix workspaces
tedix -w CLI_PROFILE auth status
```

If that profile has no correct stored login, run `tedix login ORG_SLUG` and
complete the browser flow yourself.

**Verify:** `auth status` names the intended CLI profile, organization, and MCP
gateway.

### `selected source` is `none`

**Cause:** The selected CLI profile has no usable stored login.

**Fix:** Run `tedix login ORG_SLUG`, complete browser sign-in and consent, then
check the profile again.

**Verify:** `tedix -w CLI_PROFILE auth status` reports `selected source:
stored-login` and does not print the credential.

### `Stored login renewal ... has an uncertain result`

**Cause:** A login renewal was interrupted, its reply was lost, or the renewed
login could not be saved. The CLI cannot tell whether the old token was already
replaced, and reusing it could end the login for every session sharing it.

**Fix:** Run the `tedix login --workspace CLI_PROFILE` command the message
prints, in a human terminal, and complete the browser flow.

**Verify:** `tedix -w CLI_PROFILE auth status` reports `selected source:
stored-login`.

### The live call returns an authorization or connection error

**Cause:** The selected profile, stored login, granted scopes, or gateway may
not match the intended organization.

**Fix:** Run `tedix -w CLI_PROFILE auth status`. If the login or scopes are
wrong, run `tedix login ORG_SLUG` and complete consent again.

**Verify:** Repeat the bounded, read-only namespace check in [First connection
to Tedix Cloud](./learning-paths/first-connection.md#4-make-one-read-only-live-call).
It should return a positive `count` and a short `sample`.

<a id="run-a-digital-worker-and-find-its-result"></a>

## Give an agent a task and find its result

### `Tedi not found`

**Cause:** The tedi slug is wrong or belongs to another organization.

**Fix:** Check `tedix -w CLI_PROFILE auth status`, then copy the active tedi's
slug from Tedix OS. Do not substitute its display name.

**Verify:** Run the bounded task from [Give an agent a task and find its
result](./learning-paths/first-worker.md#give-the-tedi-one-task). The CLI
should print a Home run ID.

### The CLI exits with code 3 or loses its connection

**Cause:** Exit code 3 means the server run remained active after the CLI
stopped waiting. A lost connection can also leave the run active.

**Fix:** Do not submit the task again. Read the existing run:

```bash
tedix -w CLI_PROFILE run HOME_RUN_ID
tedix -w CLI_PROFILE inspect HOME_RUN_ID --events --artifacts
tedix -w CLI_PROFILE tail HOME_RUN_ID --no-follow
```

**Verify:** Use the status printed by `run` or `inspect`. Keep the same Home run
ID until it reports completed, failed, or canceled. A successful `run` read
itself exits with code 0 even when the recorded run failed.

### The inspection does not name a tedi

**Cause:** A plain Home request may have been used instead of a direct tedi
request, or a different Home run ID was inspected.

**Fix:** Confirm that the task used `tedix tedi TEDI_SLUG ask`, then inspect
the Home run ID printed by that command.

**Verify:** The inspection names the selected tedi and includes its child run.
A Home-only answer or run ID is not a tedi result.

## Work Item does not start

Run these commands in the CLI profile for the organization that owns the Work
Item. Replace `WORK_ITEM_ID` with the ID from the item's page in Tedix OS.

```bash
tedix work readiness WORK_ITEM_ID
tedix work show WORK_ITEM_ID
```

Read each reason and next step in the readiness output. Use `--json` for the
structured state, reasons and gate details.
`work show` gives you the item's disposition and latest Attempt, if one exists.

| What you see                                                       | What to do                                                                                                                | How to verify                                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| The item is proposed and needs to be accepted                      | Ask the Work Item owner to accept it with a clear outcome.                                                                | Run `work show` again and look for `accepted`. Read readiness again for any remaining reason.             |
| The readiness detail says a person needs to answer an open request | Ask the person named on the request to respond in Tedix OS.                                                               | Run `work readiness` again and check that the wait for an answer has cleared.                             |
| The change landed and is waiting for a Check                       | Open that Check and have the assigned reviewer or runner finish it.                                                       | Run `work show` on the Check to see its latest Attempt, then on the original item to see its disposition. |
| Ready, with no new Attempt and no matching runner online           | Check **Computers** in Tedix OS. Ask the machine operator to bring a runner online for the item's executor and workspace. | Confirm the matching runner is online, then use `work show` to look for a new Attempt.                    |
| The item shows a start or retry time                               | Wait until the time shown in the readiness detail.                                                                        | After that time, run `work readiness` again.                                                              |

“Ready” means the item can be picked up. A matching runner still needs an
available slot. When `work show` reports a running Attempt, the item has started.

## Resolve approvals and failed runs

### The run is waiting for approval

**Cause:** The run proposed a delegation or action that requires an operator
decision.

**Fix:** Inspect before deciding:

```bash
tedix -w CLI_PROFILE status
tedix -w CLI_PROFILE inspect HOME_RUN_ID
```

Approve only when the target, task, and permitted actions exactly match what
you intend. Reject a broader or mismatched proposal. For approval examples, see
[Give an agent a task and find its
result](./learning-paths/first-worker.md#the-run-is-waiting-for-approval).

**Verify:** Inspect the same Home run again and confirm its status and recorded
decision.

### The failed-run output says `Recovery available`

**Cause:** The failed delegation has a blocked Work Item that the server offers
for bounded retry.

**Fix:** Inspect the evidence first. Use only the Work Item ID printed with the
recovery offer:

```bash
tedix -w CLI_PROFILE inspect HOME_RUN_ID --events --artifacts
tedix -w CLI_PROFILE retry WORK_ITEM_ID
```

The server decides whether the retry runs. If it refuses the request, stop;
do not create a replacement task automatically.

**Verify:** After an accepted retry, inspect the same Home run ID. It should
show the new child run and its current status. Repeat the inspection until the
child is terminal.

### The run failed without offering `Recovery available`

**Cause:** No retryable Work Item ID is available from that run.

**Fix:** Do not use `retry` and do not automatically submit a replacement task.
Preserve the Home run inspection and event snapshot.

**Verify:** The evidence identifies the final status and visible error. Use the
safe escalation path below when the documented connection or tedi checks do
not resolve it.

## Credits run out

### `The credits left are set aside for replies in progress. (credits_set_aside)`

**Cause:** Your organization, or a cap for this tedi or member, still has
credits, but other replies or tool runs in progress have set them aside. See
[Credits set aside for replies in progress](./credits-and-billing.md#credits-set-aside-for-replies-in-progress).

**What to do:** Wait a moment and send the message again. Credits those replies
do not use come back when they end, and after ten minutes at the latest.

**Verify:** the credits set aside in **Billing** go down, and the reply runs.

### `There aren't enough Tedix credits left for this reply. (monthly_credit_limit_reached)`

**Cause:** Your organization has no credits left from its plan or from credit
packs, or too few for the reply, and pay-as-you-go is off or has reached its
monthly cap. See
[What happens when credits run out](./credits-and-billing.md#what-happens-when-credits-run-out).

**What stops:** New work that Tedix meters in credits. A Code Mode program from
an agent, plugin or the CLI that runs in a metered sandbox is refused with this
message. A program that is only one literal tool call, such as
`discover.search({ query: "gmail" })`, skips that sandbox, so it can still
return results unless the tool itself uses credits. Tedi turns stop at
their next model call. In chat, the tedi shows a longer notice that starts with
"I couldn't complete that turn. There aren't enough Tedix credits left for this
reply." It names the pay-as-you-go limit if that was reached, and says when it or
your plan's credits start again. If only the length of the conversation is in the
way, it says to start a new chat. Tool runs say "This month's Tedix credits are
used up." instead. Retrying does not help until credits are available
again.

**What still works:** Everyone in the organization can still sign in and open
Tedix OS. Signing in does not give access to **Billing**: the Billing page
needs the **Manage billing** permission.

**Who can act:** Opening **Billing**, buying a credit pack and changing
pay-as-you-go all require **Manage billing** (`billing:manage`). By default
only organization owners have it; an admin can act only if a custom role gives
them that permission. Members, tedis and agents cannot lift the limit, so ask
an owner, or an admin whose role includes **Manage billing**. In **Billing**,
someone with that permission can:

- [buy a credit pack](./credits-and-billing.md#buy-credit-packs), which takes
  effect right away, or
- [turn on pay-as-you-go](./credits-and-billing.md#pay-as-you-go-with-a-monthly-cap)
  with a monthly cap, or raise the cap if it was reached.

If your plan includes monthly credits, they renew at the start of the next
billing month, and so does a pay-as-you-go cap. Solo, Startup, Agency, Enterprise and Group include none, and
trial credits do not renew, so without pay-as-you-go waiting does not help
there.
A message that names `tedi_monthly_credit_cap_reached` or
`member_monthly_credit_cap_reached` is a different limit: an admin set a cap
for that tedi or member. Ask an organization owner or admin to change it in
**Billing → Limits → Monthly credit caps**. See [Caps for each tedi and
member](./credits-and-billing.md#caps-for-each-tedi-and-member).

**Verify:** Under **This month** at the top of **Billing**, credits are
available again. Then repeat the call that failed; it should no longer return
`monthly_credit_limit_reached`.

<a id="check-worker-permissions"></a>

## Check tedi permissions

Tedi identity, tool grants, policies, budgets, and approvals are explained in
[What an agent may do and who approves](./workers-and-governance.md#permissions).
An approval records permission for the inspected scope; it does not prove that
the eventual answer or outside action is correct.

## Decide about self-hosting

Self-hosting is experimental and unsupported. Before treating a deployment
problem as a product incident, read [Self-hosting Tedix and the managed service
boundary](./self-hosted-boundary.md). It states the supported Cloud, public
source, local, and self-hosted boundaries and links the installation contracts.

## Escalate without exposing tenant data

Follow the [support terms for your Tedix surface](./self-hosted-boundary.md#support).

For managed Tedix Cloud beta, use the authorized private route in the
customer's agreement. Provide the CLI version, selected organization and
gateway, exact command, internal run and Work Item IDs when shown, final
status, event timestamp, and visible error. Redact credentials and unrelated
private organization content.

For a public `main` or local-mode issue, include the CLI version, command shape
with placeholders, final status, and sanitized error. Do not publish the CLI
profile, organization or tenant gateway, tedi identity, Home or child run IDs,
Work Item ID, event payloads, credentials, or private organization content.
