---
sidebar:
  order: 40
title: "What an agent may do and who approves"
topic: "Platform"
resource_type: guide
description: "What a Tedix agent may access, when it asks for approval, and what it records about its work."
summary: "The Tedix tedi model, approvals, audit records, and repository controls"
read_when:
  - Understanding the Tedix tedi model
  - Evaluating approvals, permissions, and audit records
  - Choosing controls for a repository changed by coding agents
visibility: public
---

<a id="worker-permissions-approvals-and-governance"></a>

# What an agent may do and who approves

If you need to know what a Tedix tedi may do, start with Permissions. This guide explains how access is limited and what records help you review its work. A tedi stays part of an organization over time. It is not a one-time task. It is accountable for work done by an agent instead of a person.

## What a tedi has

- its own identity and role in the organization;
- skills and connected tools it has been granted;
- memory that belongs to the organization;
- policies, budgets, and approval requirements;
- runs, rationale, and artifacts from past work;
- a runtime that can restart or change without changing who the tedi is.

Tedix keeps each tedi's identity separate from the computing resources it uses. Routine tasks run on a managed service. A job that needs a browser, a repository, or computer programs gets a temporary workstation, not permanent access to a machine.

## Four rules

| Rule                                   | What it means                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------- |
| Identity persists                      | The tedi, its memory, and its record survive the run, the session, and runtime changes.     |
| Budgets hold                           | The owner sets spend and capacity limits. A tedi cannot raise its own.                      |
| Approval follows the mutation policy   | A boundary can require an independent designated approver: a person or another tedi.        |
| The record shows who did what, and why | Who asked, who acted, under which policy, with which sources, at what cost, and the result. |

## Permissions

A tedi gets an identity, a role, policies, tool grants, and spending limits.
Approval policy applies at each mutation boundary. A boundary may require a
durable grant or an independent designated approver, which can be a person or
a tedi. Other scoped Code Mode actions can use agent auto-confirm; there is no
universal human-confirmation requirement. Consent, MFA, and user presence
remain human steps. Delegating work to another tedi passes only the scope
that work needs, not every permission the delegating tedi holds.

A tedi acts under its own identity rather than signing in as the person who
asked. The requester stays on the record, but their permissions are not
copied to the tedi.

[Team](./team.md) lists each tedi's permissions. A permission marked **Earned**
came from verified work. An organization owner can also open a tedi's row and
turn a permission on or off there. A permission the owner turned on reads
**Turned on by owner**; an earned one the owner turned off stays on record and
can be turned back on. Only a signed-in owner can change these, and each change
is written to the audit log. Other people see the same list without the
switches.

## Project Work operators

An organization owner can delegate accepting, completing and cancelling Work
to active members in a particular project. Each action checks the current
membership and the project's policy. The project must be active; removing the
grant or deactivating the member ends their delegated authority.

The owner sets `metadata.workOperators` through the project API. For example:

```json
{
	"version": 1,
	"userIds": ["member-user-id"],
	"actions": ["acceptance", "completion", "cancellation"]
}
```

List only the actions the member needs. Set `workOperators` to `null` to revoke
it; omitting the key preserves the existing grant. Review this access change
before granting it and test the member's own account both inside and outside
the delegated project. Owner and admin lifecycle rights remain unchanged.

This delegation grants no approval, factory, team, settings, secrets or billing
authority. Acceptance still needs an accountable owner and an outcome;
completion and cancellation retain their existing transition and active
Attempt checks. Recording completion does not prove the result is correct.

## Critical-only autonomy

An organization can opt into low- and medium-risk delegation and tool actions
with an immutable policy-pack revision containing
`governancePolicy.autonomy: { "version": 1, "maxRisk": "medium" }`.

Every organization also runs under a platform default, even without that
setting. Low- and medium-risk work inside the organization runs without an
approval card. That covers Work items, workspace and app changes, skill and
schedule operations, starting runs, and handing work to the organization's
own tedis. Each one is still recorded as a policy approval in Activity.
The default never covers permanent deletion or the critical actions listed
below. To turn it off, set `governancePolicy.autonomy: false`.

To let tedis also start high-risk work without an approval card, set
`governancePolicy.autonomy: { "version": 1, "maxRisk": "high" }`. Use this when
you want your tedis to work on their own by default. In this mode words such
as "publish" or "delete" in a request do not hold it by themselves, and
commands in the tedi's own cloud computer run without a card. When a tedi's
cloud computer commits a change to a repository it cannot publish to, the
refused push saves the commit on the Work Item and a Mac runner publishes it
without a person. The Work Item then shows both Attempts: the tedi's, closed
as handed over, and the runner's. When several runners on that Mac could take
the Work, only the first one prepares it. If no Mac runner is online, the Work
waits until one is. Every other action the tedi takes is rated on its own:
work with critical or unknown risk, permanent deletion and the critical
actions listed below still ask a person.
High-risk Work that a tedi runs is approved the same way. Its approval record names the
policy, not a review of that Work. High-risk Work whose own text names one of
the critical actions still waits for a person, also when Home delegates it. For
example, "send an email to the customer" asks before the tedi starts.

An operator can also switch cloud publishing on for an organization. It is off
by default. Tedix then checks the saved commit on a separate computer that is
thrown away afterwards, and publishes it to `main` without a Mac. The Work Item
records the commit, each check and its result, the Attempt and the time. A
commit that does not pass goes to a Mac runner as described here. The computer
that runs the checks holds no write access and no private scan rules.

For tool writes, enable `governancePolicy.writeTier.autoApproveLowRisk` and
set `governancePolicy.writeTier.trustedTools` to the permitted tool patterns.
An explicit `"*"` pattern provides standing consent within existing grants;
high-risk and critical actions still require a human.

An owner or admin can also let one kind of action run without asking, such as
"comment on issues". It works like this:

1. The app's tool says what it does with an action type, for example
   `comment_on_issue` on a GitHub comment tool. A tool with no action type
   keeps asking.
2. The owner or admin turns that type on with
   `mcpGovernance.setActionTypeOptIn` (`{ "actionType": "comment_on_issue",
   "enabled": true }`). Send `"enabled": false` to have it ask again.
3. Agents now comment without an approval card. Activity names the setting as
   the reason. Closing an issue is a different type, so it still asks.

Critical actions can never be turned on this way, and neither can permanent
deletion. A **This should have asked me** correction for the tool still wins.

### Actions that always ask

Five kinds of action never run on an automatic approval. A person decides
each one, every time:

- deleting data
- sending a message or file outside the organization
- spending or moving money
- running arbitrary code or commands
- changing who can see or use something

Tedix decides this from what a tool says it does, before it looks at the
tool's name. Each tool states whether it only reads, writes, or deletes
(`writeCapability`: `read`, `write` or `destructive`), and a tool that changes
anything also states how far the change reaches (`riskTier` and `blastRadius`
under `_meta["com.tedix/policy"]`). Only an ordinary write with a bounded
reach (`write` with `bounded_write`) can be covered by an approval rule.

So a harmless tool with an alarming name, such as `remove_highlight`, can be
covered once its owner states both values. A tool that deletes is held for a
person even when its name sounds mild. A tool that has not stated both values
is judged by its name as before. Imports and saves reject a non-read tool
without a write class and a compatible risk tier. Older unclassified rows
receive a conservative high-impact classification without deleting data;
only a reviewed declaration can make a tool eligible for automatic approval.

To state what a tool does, open the app's **Tools** tab and choose **Edit
safety** on the tool's row. You pick whether it only reads, changes things,
or deletes; how far one call can reach; an optional action type; and whether
it returns sensitive information or sends to the public internet. Tedix
checks the tool's setup before you save. You need the Update apps permission.
This is how you classify tools from an outside server that does not describe
its own tools.

#### When a skill run needs one of these actions

A skill can run on a schedule, with nobody watching. If it reaches a tool call
that deletes or overwrites data, and no owner has agreed to that call in
advance, the run pauses at that step. **Needs you** shows the skill, the tool
and everything the call would send. An owner or admin decides:

- **Approve** sends that one call, once, and the run continues.
- **Reject** sends nothing, and the step fails with the reason.

The request closes after 24 hours without a decision. Changed arguments, or a
change to the tool or its connection, need a new decision. A step that has
already used the network or a model directly cannot pause safely, so its call
is refused instead.

An owner can also agree in advance to one tool in one version of a skill.
That consent ends when it expires, when someone revokes it, or when the skill,
tool or connection changes. The next call then waits for a decision again.

Home dispatches eligible work immediately, waking a standby tedi when needed.
The work goes to the tedi Home chose; Home does not move it to another tedi
afterwards. Its Activity receipt identifies the task, tedi, and outcome. **This should
have asked me** saves an owner/admin correction lesson that requires approval
for that delegation class next time.

Each tedi takes two delegated runs at a time unless its policy pack sets
`workItemConcurrency` (at most eight). A delegation to a busy tedi waits in the
queue, oldest first, and starts when a slot frees. Being busy is not a risk
decision, so it creates no approval card for a person.

The same autonomy setting lets Tedix answer some internal questions itself: a
reversible follow-up, such as creating an internal Work Item, is created
directly instead of becoming a Decisions card. Activity shows a receipt with
**Undo**. Questions about consent, credentials, roles, deletion, money,
publishing or legal matters still go to a person.

High-risk work and critical actions still require a human: money or budget
changes, external messages, public publishing, consent or credentials,
sign-in or MFA, access changes, data deletion, and production authentication
or provider settings. Existing scopes, spending limits, runtime readiness,
and repository push gates still apply. Unclassified execution stays gated.

An owner/admin can run `sweep_delegation_autonomy` to recheck existing Home
delegation holds against the current policy. Carry its returned cursor until
there are no more pages. Policy releases retain an audit record; critical and
explicitly held requests remain pending. Repeating the sweep does not create
another child for an already resolved delegation.

## Persistent browser sessions

To keep one browser's tabs, cookies and logins across a tedi's turns, set
`browserSession` in its `toolPolicy` (`tedis.update` replaces the whole
`toolPolicy`, so send its other fields too):

```json
{ "browserSession": { "mode": "persistent", "name": "research" } }
```

`keepAliveMs` (60000 to 600000, the default) is the idle time before Browser
Run reclaims it. A lost browser is replaced on the next call, and the tedi is
told it restarted and may need to sign in again. Budget, hostname and human
takeover rules still apply. When you ask the tedi to finish a site action, it
can use the ordinary browser tools without asking again and records the step
in the chat. Password, code and card fields stay with you. Browser scripts
still follow the tedi's tool policy. Use `{ "mode": "dynamic" }` to stop.

Hostname rules (`browserEgress` on the organization and the tedi) become
Browser Run guardrails: the browser launches with the allowlist both rules
share, so every page and request it makes is limited to those hostnames,
between tool calls and after a restart. When the rules change, the next call
closes the browser and launches a new one. Guardrails cannot express a
denylist, so the tedi cannot run browser code while a denied hostname is
reachable; list allowed hostnames instead.

The run ledger records each browser as `browser.session.opened`, `reused`
(once per run), `restarted` or `closed`. The tedi can read its session with
`browser_session_status` and end it, discarding its logins, with
`browser_session_close`.

### Console sign-in and human takeover

A human organization owner or admin can enable **Allow Tedix console
sign-in** in the tedi's settings. It adds the `tedix-console-sign-in`
hostname preset to `toolPolicy.browserEgress.presets`, covering the console
and its sign-in dependencies. Organization restrictions, tedi policies and
approval requirements still apply. This permits browser traffic; it grants
no console identity or Workspace access.

In workspace chat, ask "Open the console; request a takeover if sign-in
needs me." For a takeover, open its approval and press **Open live view**.
The server checks the current browser before opening it. Complete the
human sign-in, consent or MFA step yourself, then approve continuation. The
approval wakes the originating tedi session, which must read takeover status
and continue only when `continuationReady` is true on the same browser.
If that browser has gone, ask for a new takeover. A replacement request for
the same browser supersedes its earlier approval; an old live-view link is
not proof the session is still available.

After continuation, the sign-in stays with that tedi for up to 8 hours, so
later turns use it without a new takeover. Tedix records who approved it, the
tedi, the organization and the site hosts. `browser_session_status` shows it
to the tedi; operators read it with `tediApprovals.getBrowserLoginSession`
and end it with `tediApprovals.endBrowserLoginSession`, which closes the
browser, discards its cookies and writes an audit event. To show it in Tedix
OS, install a workspace app with entry `tedix:app/browser-sign-in` and config
`{ "version": 1, "tediId": "<tedi id>" }`: it lists who approved the
sign-in, the sites and the expiry, with an **End session** button. A sign-in
never moves to another tedi or organization. When it expires, or the browser has
gone, the tedi's next browser call reports that the sign-in ended and asks
it to request a new takeover.

### Tedi console access

A tedi can sign in as itself to a small read-only console. Access starts
disabled. An active human organization owner or admin opens **Team → tedi →
Settings → Console access**, selects Workspaces they can open, enables
**Allow console access (read-only)** and saves. Neither a tedi nor an
external agent can grant this access.

The console shows the tedi's identity, selected Workspace names and
descriptions, and Output titles and kinds. It does not expose Output bodies,
connections or the human console. Sessions last at most five minutes;
every read checks the current grant and active tedi. Saving a grant change
revokes existing sessions. Creation and reads are audited as the tedi.
The session cannot write, run, approve or widen its own access.

From workspace chat, ask "Read this Workspace in your own console and tell
me which Documents are listed." The tedi uses its existing identity through
the session broker and the organization's `/tedi-console` entry; it must
never borrow a human session or expose credentials in chat, links or logs.
If access is missing, give the administrator the exact setting above.
Changes still go through a Work Item and the usual approvals; an approval
does not turn the read-only console session into a write credential.

## What Tedix records

- who or what asked for the work;
- which tedi or external agent did it;
- the tools and sources it used;
- approvals and policy decisions;
- the artifacts it produced and any provider references for outside actions;
- costs, where the provider reports them.

A settled result is what the tedi reported. Completion does not require a
separate review, and it does not mean the result is correct. When someone
checks the result, they can record that it held up or that it did not.

When a person who owns a Work Item comments during a live agent run, Tedix
saves a coordination request and a follow-up for that run. Saving the request
does not prove that the agent received or read it. Before reporting success
or voluntarily cancelling, the running session must read the current Work
context and explicitly respond to the request with `coordination_update`.
Another session's response or a delivery receipt does not count. An
acknowledgment records the agent's response; evidence of continued execution
is separate. Failure and expiry can still end a run safely. Comments after
a run ends do not restart it or change its budget.

Approvals and limits do not make every automated decision correct. They limit what a
tedi may do, keep the record, and make review and rollback possible.

## Compared with the Agent Access Model

[Cloudflare's Agent Access Model](https://blog.cloudflare.com/the-agent-access-model/)
describes a reference architecture for agent permissions. This table compares
current Tedix behavior with it; it is not a claim of conformance.

| Model component           | Tedix today                                                                               | Gap                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Agent Identity Broker     | Tedis and external agents have distinct identities.                                       | No per-task, sender-bound credential that carries the requester and task.               |
| Task-scoped Access Engine | Policy packs, MCP scopes, skill manifests, and Work Item admission limit different paths. | No single per-action ceiling across task, requester, agent, resource owner, and tenant. |
| Mediation Layer           | The MCP edge, skill allowlists, and workstation egress broker check their own paths.      | No shared task state enforced across every tool, process, and network hop.              |
| Trust Ratchet             | Static grants, budgets, approvals, and expiring leases limit work.                        | No automatic one-way narrowing of permissions across a task graph.                      |
| Agent Activity Log        | MCP and Code Mode telemetry, Work Items, and audit tables record who did what.            | No single append-only log of a whole task graph including network activity.             |
| Grant Review Loop         | People can correct Work Item outcomes and change grants.                                  | No automatic recommendations for future grants.                                         |

The code behind each row starts in `packages/auth/src/principal-identity.ts`,
`packages/mcp-shared/src/auth/scopes.ts`, `apps/mcp/src/index.ts`,
`apps/tedi-workstation-egress-broker/src/index.ts`, and
`packages/db/src/schema/audit-events.ts`.

## Repositories changed by agents

Use the lightest controls that cover the repository's real risk. Tedix does
not require any special Git service or key.

- Keep normal tests, branch protection, and risk-appropriate reviews.
- Link the Work Item, agent run, and commit when attribution helps.
- Give agents only the repository and deployment permissions the task needs.
- Check source changes, test runs, and production behavior separately.
- Keep changes small and keep a tested way to roll back a release.

A commit reference names a change; it does not show that tests passed or that a
deployment worked.

## Review outbound work

An outbound Work Item keeps a draft with the project that requested it. It can
represent an email, social reply, post, proposal or invoice. The draft carries
the recipient, channel, author, reasoning, source facts and risks. A factory or
local session can submit it through `submit_outbound_draft`; it does not send
anything.

Organization administrators configure reviewer tedis by channel and topic in
D1 through `configure_outbound_review`. There is no built-in organization or
department roster. The selected tedi checks voice, source grounding and
commitments, then submits its verdict through `review_outbound_draft`. Sources
that cannot be checked should block approval or require changes.

After review, the addressed person sees an Outbound card in Work → Needs you.
Files → Apps → Outbound lists the same Work items.
The card shows the draft, reviewer notes and grounding. Edits invalidate the
review and return to the reviewer. An existing open input request or question
can become the card without changing its original prompt or history.

“Approve & send” is available for email through the person's own verified Gmail
connection with compose consent. It creates and sends the reviewed text only
after the person clicks. “Approve (I'll send)” records approval while leaving
delivery unconfirmed; other channels offer copying and a supplied draft link.
A timeout after sending locks the card for reconciliation rather than retrying
and risking a duplicate. Approval never completes the broader Work outcome.

Approvals, edits, feedback and rejection are recorded with their draft revision.
Approval is a positive style example; an edited approval retains the original
and final wording. These signals enter the existing personal/team lesson
pipeline and the reviewer receives the feedback. The person's profile shows
their last ten approvals. They can also import up to ten sent emails through
their own read-consented Gmail connection. Raw imported mail stays in their
personal style store; only aggregate style measurements reach the reviewer.
