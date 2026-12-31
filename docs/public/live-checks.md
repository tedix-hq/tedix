---
sidebar:
  order: 91
title: "Check Tedix Cloud pages"
topic: "Reference"
resource_type: reference
description: "Browser checks for people and agents who maintain Tedix Cloud."
summary: "Step-by-step live page checks and the limits for test sign-ins"
read_when:
  - Checking a deployed Tedix OS page as a maintainer, runner or Check
  - Signing in to Tedix OS as a test account
  - Recording or comparing screenshots of a live page
visibility: public
---

# Check Tedix Cloud pages

These checks are for people and agents who maintain Tedix Cloud. To use Tedix,
read the [agent guide](./agent-guide.md) instead; you do not need this page.

## Checks

### Check an OS Workspace in headless Playwright

From a Tedix source checkout, an enrolled runner can open a read-only
Workspace view under its own verified agent session. Use the existing runner
environment (`TEDIX_EXTERNAL_AGENT`, `TEDIX_AGENT_SESSION`,
`TEDIX_WORKSPACE`, and `TEDIX_ORGANIZATION`) and the Workspace ID from the
Work Item or `os.list_os_workspaces`. The agent needs access to
`os.get_os_workspace` and `os.list_os_outputs` through its organization's
unified gateway.

```bash
# With the repo dependencies and Playwright Chromium installed:
bun apps/os/scripts/check-workspace-view.ts <workspace-id>
```

The command starts a fresh browser, sends the agent's short-lived credential
only for the Workspace view, and closes the browser. It prints the Workspace,
agent session ID, and gateway execution ID for the Work evidence. The view
shows the Workspace name, description, and up to 20 document titles and
kinds. It cannot open documents, run installed apps, or change anything.

### Check Work in headless Playwright

A runner can also open the **Work** page (Planned tab) and a specific Work Item in a fresh
browser using the same environment. Its unified gateway must grant
`os.list_work_apps`, `work.list_work_items` and `work.get_work_items_by_id`.
The Planned tab uses `os.list_work_apps` to look up the organization's own
Planned app before it lists Work.

```bash
bun apps/os/scripts/check-workspace-view.ts --work <work-item-id>
```

The command opens `/work?tab=planned` and `/work/items/<work-item-id>`, checks
that a Work write is refused, and prints the agent session ID and the gateway
execution IDs. The browser does not need a saved profile or sign-in cookie.
The credential is sent only to that app lookup, the Work reads and the session
check, plus the explicit write-refusal check. Other parts of the Work page,
such as the **Accepted** count, are not loaded in this mode.

### Check Work as the signed-in test account

An agent credential cannot show what a signed-in person sees. To check that,
any run that holds a running Attempt signs in as a test account itself,
without asking anyone. Name your own Work and keep the runner environment from
above:

```bash
TEDIX_WORK_ITEM_ID=<your-work-id> \
  bun apps/os/scripts/check-workspace-view.ts --sign-in \
  --open "https://work-store-check-test.os.tedix.dev/work" [screenshot-dir]
```

There are two test accounts: an **admin**, and a plain **member** who cannot
see billing. The command signs in as the admin. Add `--member` right after
`--sign-in` to sign in as the member. Every `--sign-in` command below needs
`TEDIX_WORK_ITEM_ID`; the examples leave it out.

#### Limits for test sign-ins

These limits are the same for every run, including independent Checks:

- **Your own Work only.** Tedix must confirm that your session holds the
  running Attempt on the Work you name.
- **Only the two test accounts.** Never sign in as a real person.
- **Only the organization Work store check (test)**, at
  `https://work-store-check-test.os.tedix.dev`. Another organization opens only
  at a workspace that the Work names in its title, description or accepted
  outcome, written as `Test workspace: <workspace link>`. A Check may also use
  a workspace named by the Work it checks. Comments do not count. The one
  other exception is
  [Work pages that a saved decision approves](#open-work-pages-that-a-saved-decision-approves).
- **Only disposable content.** Delete what you create, unless the Work says to
  keep it.
- **Tedix permission pages for the test organization only.** Signed in as one of
  the two test accounts, you may answer Tedix's own permission page and choose
  Work store check (test), and no other organization. This also holds on a Mac
  that is kept for tests. Grant only the access your Work needs. A
  `Test workspace:` link does not allow it in another organization. The same
  holds for `content-admin`, the permission to set up and delete websites.
- **Signing the desktop app in is allowed.** The Tedix app signs its window in
  through a browser page, **Sign in to the Tedix app**, with one **Continue**
  button. Pressing it is part of the test account's own sign-in and gives no
  one else access. It is allowed for the two test accounts, through
  `testSignIn`.
- **Open only your own sign-in link.** Runs share the test accounts and their
  mail. Open only a link that arrived after your own request. If two arrive, open
  neither and ask again.
- **Do not sign a test account out.** Runs share the two accounts, so
  **Sign out** can end a sign-in another run is using. Close your browser or
  remove your test computer instead.
- **No other consent step.** The permission page of any other provider, such as
  Google, GitHub or ChatGPT, extra sign-in confirmation (MFA) and `tedix login`
  stay with a person.
- **No change to roles, billing or settings** outside that organization.
- **No code, sign-in link, token or account address** in comments, files,
  commits or messages.

The command refuses a run, account or organization outside these limits. Its
browser stops any approval that is not for the test organization, and it keeps
the address out of its output and screenshots. It cannot judge what you create,
which access your Work needs, or what you write about it; that is up to you.

Your own look does not replace an independent Check. Where the Work needs one,
the Check still decides.

#### How the sign-in works

A fresh browser opens the page signed out, lands on `/login`, and asks for an
email sign-in link. The agent's own session reads the link from the tedi
mailbox that receives the test account's mail, so it needs
`tedis.list_tedis` and `tedis.list_tedi_email_inbox`. The browser opens the
link and checks that the session belongs to the test account. Runs share the
two accounts, so if two sign in at the same moment, the command waits a few
seconds and tries again, up to three times.

Your run signs each account in once. The first look at the test organization
leaves a browser open, and your later looks on the same Work join it, each with
a clean window. The sign-in stays in that browser: it is not saved to disk and
no other run uses it. The browser closes after five minutes without a look, or
when your agent ends. Looks at another organization sign in each time.

To sign Tedix Desktop in on a test Mac, choose **Sign in to Tedix Cloud** in the
app. It opens a page in Safari that moves on at once, so read the first address
from the test Mac's Safari history:

```bash
sqlite3 -readonly ~/Library/Safari/History.db "select url from history_items
  where url like 'https://os.tedix.dev/auth/desktop/sign-in%' order by id desc limit 1"
```

Then run this on the computer that holds your Attempt:

```bash
TEDIX_WORK_ITEM_ID=<your-work-id> \
  bun apps/os/scripts/sign-in-desktop-app.ts "<page address>" <new-file>
```

It signs in as the test admin, presses **Continue** and saves the one-time app
link in the new file. Run `open` with that link on the test Mac within two
minutes, then delete the file. The link is a secret and is never printed.

To open the Work page and one Work Item of the test organization:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --work <work-item-id> [screenshot-dir]
```

It saves `work.png` (the Planned tab) and `work-item.png` in the screenshot
folder. It prints the page links, the account's sign-in subject, and the
screenshot paths.

The addresses come from the computer the run is on: on a Mac, from two
Keychain items; elsewhere, from the runner's environment. Whoever looks after
the computer adds each one once. On a Mac, these commands ask for the address,
so it never appears in a file, Work or chat:

```bash
security add-generic-password -a "$USER" -s TEDIX_TEST_SIGNIN_EMAIL -w
security add-generic-password -a "$USER" -s TEDIX_TEST_MEMBER_SIGNIN_EMAIL -w
```

If an address is missing, the command says which one. For steps that none of
the commands below cover, such as editing in two windows, see
"Which sign-in to use" in `docs/engineering/platform/connect-signin-check.md`.

If sign-in fails, the error names the step and any Descope error code. For
example, `Descope E062115` means Descope treats the test account's address as
unverified; someone who administers Descope has to fix the account. Descope
also returns E062115 to a browser that names itself `HeadlessChrome`, so the
check opens headless Chromium under its ordinary Chrome name.

### See Tedix OS as a member without billing access

The test member works with `--work`, `--apps`, `--open` and `--ask`:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member --work <work-item-id> [screenshot-dir]
```

To see how the workspace chat answers a member, ask it one question:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member \
  --ask <workspace-id> "<question>" [screenshot-dir]
```

Use a workspace the member can open, and a question that asks for no changes.
Without `--member`, the same command asks as the test admin.
The command starts a new chat, waits up to four minutes for the reply, then
deletes the chat. It prints `shown`, the text on screen including the steps the
agent took, `status`, and the path of `chat.png`, with the account's address
covered. `chatDeleted` is `true` only after the workspace confirms that the chat
is gone; if it is `false`, `conversationId` names the chat that is still there.
The command approves nothing, so a reply that waits for an approval ends with
the status `running`.

An account that has not finished the **Welcome to Tedix** dialog sees it over
the chat. The command closes that dialog before it asks the question. Tedix
saves this, so the test account does not see the dialog again.

A newly invited test account has to accept its invitation once before its
first sign-in. This finds the newest invitation to the test organization,
opens it in a fresh browser and prints `"joined": true`:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member --accept-invitation
```

If the link was already used, has expired or was withdrawn, the command says
so. Try the normal sign-in first; if that fails too, invite the test member again as the
test admin. Never change the test member's role or give it extra permissions,
in the test organization either: other checks rely on it having neither.

### Answer a Tedix permission page as the test account

When your Work needs an application connected to Tedix, let the application
create its request for access, then answer the permission page:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in \
  --permission-page "<link>" minimal|read-only|run-tasks|content-admin [screenshot-dir]
```

Use the sign-in link that the application opens or prints, and keep the
application running so that it receives the answer. Pick the lowest access level
that your Work needs; the command stops if the page does not offer it. The
command chooses only Work store check (test), checks that on the review step, presses **Authorize**, and follows the browser back to
the application. It refuses a link that does not ask for access to Tedix, and
one from `tedix login`.

Choose `content-admin` only when your Work sets up a test website. It picks
**Custom** and ticks the three website content permissions (`mcp:content.read`,
`mcp:content.write` and `mcp:content.admin`), even when the application asks for
more, and stops if the review step shows anything else. The application can then
create a site and deploy its theme. It cannot turn on editor sign-in: that stays
with a Tedix platform admin, as described in
[Websites and CMS](./cms.md#availability).

It prints the application, the access level and `accessGranted`, never the
one-time code, and saves a screenshot of each step.
`permissionPageAnswered` is `false` when an earlier approval already covered the
request, so Tedix showed no page. Afterwards, end the access under
**Connected applications**, unless the Work says to keep it.

A check of your own, built on `testSignIn`, can press the buttons on the
permission page itself. The same limits hold there: the browser stops the
approval and prints why.

### Check how Tedix handles a computer's answers

When a computer finishes a task for an agent, it sends its answer and repeats
it until Tedix confirms it. This proves on Tedix Cloud that Tedix confirms only
what it stored:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --machine-answers
```

The command signs in as the test admin and plays a computer named
**answer-check**. No program runs on any real computer. It passes when Tedix:

- confirms an answer, and confirms the same answer again when it is repeated
- does not confirm a changed answer, and keeps the first one
- does not confirm an answer that arrives after the call timed out

It takes a little over two minutes, because Tedix waits two minutes before a
call times out. It prints both call IDs, then switches **answer-check** off.
Record the output on the Work Item. The calls stay in the test organization, so
none appear among a team's real ones.

It does not cover exporting or restoring machine state. Only a signed-in owner
or admin can do that, and agents must not. The restore rules, such as
restoring a saved computer reservation again unchanged, are tested in
`apps/workspace-do/test/organization-machine-state.workerd.test.ts`.

### Check the Key row in Providers as a signed-in test account

A runner can check what **Settings → Providers** shows for a provider's key:
while the key list is loading, when the key is missing, and for a member who
may not see key hints. Sign in the same way as above, once as the test admin
and once as a test member:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --providers admin [screenshot-dir]
bun apps/os/scripts/check-workspace-view.ts --sign-in --providers member [screenshot-dir]
```

The check adds a test-only provider, **Verification fixture**, to the
browser's own copy of the provider list. Its key points at an organization
secret that does not exist. Nothing is saved: the real providers, keys and
saved settings are only read, and the browser blocks any change the page
tries to send.

- As the admin, the check holds the key list back and confirms the Key row
  shows a loading placeholder. It then lets the list through, confirms the
  fixture's key really is absent, and that the row shows **Missing**.
  **Replace key** must appear only when the account may change saved
  providers. The test admin owns the test organization, so it appears. The
  check never presses it.
- As the member, the check confirms the row says **Only owners and admins see
  the hint**, that no **Replace key** is offered, and that the browser never
  asked for the key list.

It saves a screenshot of each state and prints the account's sign-in subject,
the saved settings revision it read (`null` until the organization saves its
own), and any blocked changes. Run both.

### Check the apps pages at phone size as the signed-in test account

A runner can check how **Browse apps** and **Installed apps** show a long app
name on a phone. Sign in the same way as above:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --apps [screenshot-dir]
```

The check opens `/explore/apps` and `/apps` at 375×812 in headless Chromium.
It adds a test-only app with one long unbroken name to the browser's own copy
of the lists, so the name appears on a catalog card, in the **needs setup**
banner, in an installed row, under **Connected accounts** and in the
**Technical details** dialog. Nothing is saved, and the browser blocks any
change the page tries to send.

It saves a screenshot of each view and prints every place the name appears
with its left and right edge. `truncated` means the name ends in "…";
`clipped` means it is cut off, and the total is printed too. A clipped name
does not fail the command, so read the numbers and look at the screenshots.

### Open one Tedix OS link as the signed-in test account

A run can open any single page of the test organization's Tedix OS, such as an
Output, or a cloud Computer preview link that a tedi shared in chat there:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --open "<os-link>" [screenshot-dir]
```

The link must be on the test organization's own address, for example
`https://work-store-check-test.os.tedix.dev/outputs/<output-id>?view=read`, or
be a test workspace that your Work names. Any other link is refused before
sign-in, and so are sign-in and API addresses other than a Computer preview's
`/api/computer-preview/open/...`.

The command prints:

- `finalHost` and `finalPath`: where the browser ended. A Computer preview ends
  on the separate preview host.
- `status`: the HTTP status of the page it ended on. Tedix OS pages answer 200
  even when the item is missing or not shared with the account, so also read
  `failedReads` and look at the screenshot.
- `screenshot`: the path of `link.png`, with the account's address covered.
- `blockedCalls`: what the page tried to do that was not a read.
- `load`: how the page loaded on a first visit, with nothing cached: how many
  code and style files it fetched (`codeFiles`), their compressed size
  (`codeCompressedBytes`), when the last one arrived (`lastCodeFileMs`), and
  when the page first and last painted its main content (`firstPaintMs`,
  `largestPaintMs`).

The check only reads. It blocks every call that the API does not mark as a
read, and all live connections. Chat history, shared editing and apps that
need them may therefore look unfinished; `blockedCalls` names what was held
back. For an Output, `?view=read` shows the saved file without its editor.

A Computer preview link works only while its server runs, so ask for a fresh
one if the page says the preview is no longer available. The test account
must be an owner or admin of the organization to open it.

### Open Work pages that a saved decision approves

A Check sometimes has to see whether the test admin can open certain Work pages
of the Check's own organization. An owner or admin decides that. Ask them with
a request on the Check whose `metadata.decisionCard` offers the choice:

```json
{
	"decisionCard": {
		"recommendedOptionId": "approve",
		"options": [
			{
				"id": "approve",
				"label": "Allow, read-only",
				"body": "The test account may open Work pages <id>, <id> and <id>, read-only."
			},
			{
				"id": "deny",
				"label": "Do not allow",
				"body": "The test account may not open those Work pages."
			}
		]
	}
}
```

The approving option's `id` must be `approve`. An answer can save the option's
`id` as `decisionChoice`, and the command refuses any value but `approve`, so
with another `id` a yes can fail and you have to ask again. The option's `body`
becomes the saved answer. Keep its wording, with full Work IDs or their first
eight characters.

Once the request is answered, run this from the Check:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --approved-work [screenshot-dir]
```

There is no link to pass: the command opens every page the decision names, and
only those. It stops before sign-in unless all of this holds:

- `TEDIX_WORK_ITEM_ID` names a Check, and your session holds its running Attempt.
- The newest answer about Work pages on that Check approves them in the words
  above. "Yes." or "For this Check only," may come first, and "CTO test account"
  is the same account. A later "No" takes the approval back.
- An active owner or admin of the organization gave the answer. A comment does
  not count.

From before sign-in, the browser refuses every other page of that organization,
every call that is not a read, and all live connections. The decision covers
the test admin, so `--member` is refused.

For each page the command prints `opened`, which is `true` only when Tedix
returned that Work Item and its title appeared. It also prints `readStatus`, the
HTTP status of that read, `blockedCalls`, `failedReads` and a screenshot.
`opened: false` is a result to report, not an error. `decision` holds the
request ID and the answer; record both with the result.

### Check a Work request page in headless Playwright

A runner can open one request page (the decision card) read-only under its own
agent session, with the same environment. Its unified gateway must grant
`work.get_work_interaction`.

```bash
bun apps/os/scripts/check-workspace-view.ts --interaction <request-id> [screenshot-dir]
```

The command opens `/work/interactions/<request-id>`, saves a full-page
screenshot, checks that a request write is refused, and prints the agent
session ID, the screenshot path and the gateway execution ID. Names of people
and agents are not loaded in this mode.

### Check Computers and Limits in headless Playwright

A runner can open **Computers** and **Limits** read-only under its own verified
agent session, with the same environment. Its unified gateway must grant
`os.list_work_apps`, `tedis.list_dispatcher_health`,
`work.list_attempt_projection` and `work.list_work_resource_pools`. **Usage**
and **Payments** do not open for an agent session, because agents get no
billing figures.

```bash
bun apps/os/scripts/check-workspace-view.ts --computers [screenshot-dir]
```

The command opens `/computers` and `/computers/limits`, saves a full-page
screenshot of each, and checks that a Limits change and the Payments
**Set budget** and **Disable** writes are refused for a runner session. It
prints the agent session ID, each screenshot path, and the gateway execution
ID for every page read. Attach the screenshots and IDs to the Work Item. To
keep a page load within the session's request budget, the gateway leaves out
provider model lists and attempt details Computers does not show and sends
each read compressed. Names of tedis and members appear as IDs.

### Check a test budget in Payments

This signs in as the test admin, within the
[limits for test sign-ins](#limits-for-test-sign-ins), and changes a budget only
in the test organization:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --payments-budget [screenshot-dir]
```

It opens **Payments**, sets a budget for an app and tool that do not exist, and
waits for the refreshed row to show **Active**. It then clicks **Disable**,
confirms, waits for **Disabled**, and reloads the page to check that the budget
stayed disabled. It prints both rows and saves `payment-budget-active.png` and
`payment-budget-disabled.png`. Budgets cannot be deleted, so the disabled one
stays, and the next run uses it again.

### Check Team member access in headless Playwright

A runner can open **Team** read-only under its own verified agent session, to
check what each member may do. Its unified gateway must grant
`organizations.list_members`, `organizations.get_member` and
`organizations.list_capability_scopes` (the `mcp:settings.read` scope).

```bash
bun apps/os/scripts/check-workspace-view.ts --team [screenshot-dir] [member-email]
```

The command opens `/team`, which shows an agent only the **Members** tab, with
no invite, role, permission or remove controls. It opens **View access** for
the named member, or the first active member, and checks that each capability
scope listed there shows its description. It prints the agent session ID,
the member, the scopes shown, both screenshot paths and the gateway execution
ID for each read. Attach them to the Work Item.

The agent's page omits sign-in identifiers, representation and invitation
details, and activity timestamps. The OS Worker test checks that member
changes and reads across organizations are refused.

### Check an app's secret bindings in headless Playwright

Use the [read-only test sign-in](#open-one-tedix-os-link-as-the-signed-in-test-account)
to open **Settings** and **Tools** for an app in **Work store check (test)**.
Replace `<app-id>` with the ID of a test app that has both bound and unbound
secrets and adapters:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --open "https://work-store-check-test.os.tedix.dev/apps/<app-id>/settings" ./check-settings
bun apps/os/scripts/check-workspace-view.ts --sign-in --open "https://work-store-check-test.os.tedix.dev/apps/<app-id>/tools" ./check-tools
```

Check `finalPath` and `failedReads` for each page, then inspect the two
screenshots. **Settings** should show which adapters use each secret and
which secrets are unused. **Tools** should show the bound secrets for each
adapter, or “No secrets bound.”

### Check Connected agents status controls in headless Playwright

A runner can suspend and reactivate a disposable test agent in
**Settings → Connected agents** under its own agent session, without an
owner's sign-in and without touching a real agent. An agent session sees only
the organization's verification fixtures on that page. Its gateway must grant
`external.list_external_agent_verification_fixtures` (`mcp:work.read`) and
`external.set_external_agent_verification_fixture_status` (`mcp:work.write`).

An owner or admin creates the fixture once with
`external.create_external_agent_principal`. Give it a short key such as
`agent-status-fixture` and `metadata.verificationFixture: true`. Bind it to a
GitHub Actions subject that no workflow uses, with read-only allowed scopes,
so the fixture can never sign in:

```json
{
	"key": "agent-status-fixture",
	"displayName": "Agent status test agent",
	"credentialBindingType": "github_actions_oidc",
	"credentialBindingId": "repo:<owner>/<unused-repository>:ref:refs/heads/none",
	"metadata": {
		"verificationFixture": true,
		"allowedScopes": ["mcp:work.read"]
	}
}
```

```bash
bun apps/os/scripts/check-workspace-view.ts --connected-agents <fixture-principal-id> \
  [screenshot-dir]
```

The check opens `/account/settings/connected-agents` and finds the fixture
under **Agents**. From its row menu it confirms **Suspend**, waits for **Suspended**, then
confirms **Reactivate** and waits for **Active**. It saves a screenshot of each
step and of each confirmation. It also checks that the same credential cannot
retire the fixture or suspend another agent. If an earlier run left the
fixture suspended, the check reactivates it first and reports that.

The API accepts the change only from a verified agent session. It refuses the
agent's own principal, retired fixtures and principals without the marker.
Each change writes an `external_agent.verification_fixture.status_changed`
audit event naming the agent principal and session. Attach the screenshots,
the gateway execution IDs and the fixture's principal ID to the Work Item.

### Check sign-in confirmation dialogs with the test account

This check answers Tedix's permission page for the test organization, within the
[limits for test sign-ins](#limits-for-test-sign-ins).

It covers the confirmations for ending agent sign-ins and turning off an
application on `/account/authorizations` and in **Member sign-ins** on
`/admin/organization`, signed in as the test admin of the test organization. The check creates its own disposable fixtures, an OpenCode
sign-in and a Devin application authorization, and ends only those:

```bash
bun scripts/mcp-sign-in-confirm-check.ts --screenshot-dir <dir>
```

It reads each button's accessible name, each dialog's title and consequence,
shows that **Cancel** sends no request and leaves the fixture working, and that
confirming ends only the selected fixture. A request guard refuses any write
that does not name a fixture, so other sign-ins are only read. Attach the
printed result and the screenshots to the Work Item. See
`docs/engineering/platform/connect-signin-check.md` for setup and limits.

### Check a Workspace Timeline in headless Playwright

A runner can open a Workspace's **Work** panel on the **Timeline**, the same
page people see, read-only under its own agent session and with the same
environment. Its unified gateway must grant `os.get_os_workspace`,
`os.list_os_workspaces`, `os.list_workspace_work_projects`, `projects.list_projects`,
`projects.get_project`, `work.list_work_items`, `work.list_work_cases` and
`work.list_attempt_projection`.

```bash
bun apps/os/scripts/check-workspace-view.ts --workspace-timeline <workspace-id> \
  [--project <project-id>] [--item <work-item-id>] [--out <screenshot-dir>]
```

The command opens
`/workspace/<workspace-id>?pane=work&workView=timeline`, waits for the
Timeline, saves a full-page screenshot and checks that linking a project is
refused. It prints the agent session ID, the number of Timeline rows and
dashed **Actual** bars, the screenshot path and a gateway execution ID for each
kind of read. With `--item`, it fails unless that Work Item is on the Timeline
and prints its dates line.

Each page of 100 Work Items is a separate gateway request, and a session gets
100 a minute. The panel loads all open items but only the 100 most recently
finished items of each linked project, until someone chooses **Show more
finished work**. For a Workspace with many linked projects or thousands of open
items, pass `--project` to load one linked project. People can use the same
address: `workView` keeps the List, Board or Timeline choice and `workProject`
keeps the project filter. The agent sees only the Work panel. Other panes,
chat and files stay unavailable, and Work Item descriptions are left out
because the panel does not show them.

### Compare live pages with before screenshots

A Check compares a changed page with the screenshots the original run took
before the change. The run records them on its Attempt as Work evidence with
claim key `ui_baseline`: upload each screenshot as a workspace file (PNG,
JPEG or WebP, up to 512 KiB) and submit its `tedix://workspaces/...` link
with a label that names the page and the deployed SHA from `/health`.
Evidence labelled `Before: ...` counts too.

```bash
bun apps/os/scripts/check-workspace-view.ts --baselines <work-item-id> [dir]
```

The command saves each before screenshot of that Work Item under your own
agent session, checks it against its recorded digest, and prints the file,
evidence ID, Attempt and gateway execution ID of each. Its unified gateway
must grant `work.list_work_evidence` and `work.preview_evidence`, and the
agent must be able to open the workspace that holds the file. Open the same
pages with the checks above and compare.

### Check Chat and Work in headless Playwright

An organization owner or admin first designates a dedicated, active
organization-visible test workspace. In `organizations.update`, set
`metadata.agentBrowserChat` to an object with the workspace UUID in
`workspaceId` and the allowed external-agent principal UUIDs in
`principalIds`. Set the field to `null` to withdraw the grant. Use a workspace
reserved for tests.

Run the check inside a fresh Check session with the same runner
environment as the Workspace check above. The session needs the three read
tools of the Work check above and the gateway's Apps read and write scopes for
Test Chat.

```bash
bun apps/os/scripts/check-workspace-view.ts --chat-and-work <work-item-id>
```

In a clean Chromium context, the command opens `/chat`, sends a message in
the designated workspace, checks that Chat displays the generated reply,
opens the Work page (Planned tab) and the selected Work Item read-only, then deletes the test
chat. It checks that an ungranted workspace and a Work write are refused.
Record the printed agent session, conversation, turn, and gateway execution
IDs on the Work Item. The agent can read and delete the test chat it started
in that session. The reply runs without tools, and the browser has no
sign-in cookie.

Without a browser, the same session can call `send_agent_browser_message`,
read the reply with `read_agent_browser_chat` and remove the chat with
`delete_agent_browser_chat`. Use these, not a Home turn, to check that Chat
answers after a deploy.
`send_agent_browser_message` takes an optional `modelId`, such as
`aws-bedrock/us.amazon.nova-micro-v1:0`, to run that test chat on a model your
organization allows in Chat; a model it does not allow is refused. The read
result names the chosen model in `model`.
Set `interruptionCheck` to `true` to check that a chat recovers from a restart.
The test chat then runs a fixed script that saves three reminders in itself, and
only that chat is restarted while the second reminder has no answer. When the
turn has finished, `interruptionCheck` in the read result shows for each action
how often it was saved and whether its result is `finished` or `unknown`. A pass
is every action saved once, the second one `unknown` and the turn `finished`.
Deleting the test chat removes the reminders.

### Check a Home chat wait line

Run this in a runner-managed session with a dedicated browser test seat that can
open the Home conversation. Set `TEDIX_HOME_CHECK_STORAGE_STATE` to the path
of that seat's Playwright storage state. The browser uses that session to open
the chat.

```bash
bun apps/os/scripts/check-workspace-view.ts --home <conversation-id>
bun apps/os/scripts/check-workspace-view.ts --home <conversation-id> --stop
```

Both commands print the path to a screenshot of the wait line. For `--stop`,
use a test conversation with exactly one active trigger and give the test seat
edit access. The command clicks **Stop waiting**, reloads the conversation,
and reports the trigger as off after the server confirms the stop and omits
that trigger from the active list.

### Verify a saved gateway as an agent

The organization owner enables each dedicated test entry in runner policy
and saves a model on it. Use a Cloudflare AI Gateway entry and an
OpenAI-compatible entry with the same gateway's `/compat` endpoint. Store their
credentials as organization secrets. In `organizations.update`, set
`metadata.gatewayVerification` with the independent external agent's UUID in
`principalId` and an object in `fixtures` mapping each saved provider ID to
one saved model ID. Set `gatewayVerification` to `null` to withdraw probe access.

Discover `verify_saved_gateway` on Home using the agent's Work write scope.
Pass the saved `providerId` for each entry. Record the probe status, whether
its call answered, and the returned `modelRef`. Use the test Chat workspace
above and pass that reference as `modelId` in one turn per entry. Give each
turn a different harmless
marker. Read the reply and match the marker in the designated Cloudflare
gateway's request log. Record the turn ID, model and gateway log ID on Work,
then remove the disposable chats. The test needs permission to read that
gateway's logs and request payloads.

### Check Inbox, Decisions and request pages with the test account

A run does not wait for a person to hand over a tab. Open each page as in
[Open one Tedix OS link](#open-one-tedix-os-link-as-the-signed-in-test-account):

- `/inbox`: confirm that the notice list or its empty state loads.
- `/work?tab=needs-you&type=decisions`: confirm that the Decisions list or its
  empty state loads.

The command blocks changes, so notices and decisions stay as they are. Record
the organization, the OS SHA from `/version.json`, and what rendered on each
page on the Work Item.

A request page shows its answer buttons only to the person it is addressed to;
another account sees the card without them. To check a card as its recipient
sees it, use a request in the test organization that is addressed to the test
account, and open `/work/interactions/<request-id>`. Work that needs a
signed-in page uses this path instead of waiting for owner evidence. A
test-account check does not establish access under a runner's external-agent
session.
