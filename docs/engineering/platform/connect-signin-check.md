---
summary: "How an agent runs a Connect sign-in check headlessly with the CTO test account"
read_when:
  - Verifying Connect sign-in, consent or organization-choice behavior live
  - A Check needs a real Descope sign-in and no person is available
title: "Headless Connect sign-in check"
---

# Headless Connect sign-in check

Some Connect behavior can only be confirmed with a real sign-in: the Descope
consent skip, the organization choice, and what a token carries. An agent can
run that sign-in itself with the designated test account. No real person's
sign-in is involved.

## The test account

- The designated Descope test account belongs to Tedix. Its email codes arrive
  in the CTO tedi mailbox.
- The owner of the organization allows agents to use this account for
  verification only. Use it for nothing else, and never run this against a
  real person's account: their sign-in and consent stay theirs.
- The script reads the six-digit code with the agent's own Connect login
  (`tedis.list_tedi_email_inbox`), so the agent needs read access to that
  mailbox. It writes no Tedix CLI credentials and keeps tokens in memory.

## Which sign-in to use

Both paths work for the test account:

- **Tedix OS pages:** use the email link from the normal `/login` page. Run
  `check-workspace-view.ts --sign-in`, described in
  [Check Work as the signed-in test account](../../public/agent-guide.md#check-work-as-the-signed-in-test-account).
- **Connect sign-in, consent and tokens:** use the six-digit email code on the
  consent page. The scripts on this page do that.

The email link follows the
[limits for test sign-ins](../../public/agent-guide.md#limits-for-test-sign-ins),
which every run shares. The scripts on this page that answer the consent page
are outside them: run those only when your Work asks for that check by name.

For steps that no `--sign-in` command covers, write your own check around
`testSignIn` in `apps/os/scripts/workspace-view/sign-in-fixture.ts`. Its
`check(path, useSession)` applies the same limits and hands you the signed-in
page. That page can still be on the sign-in address, so start by opening your
page in the test organization. Descope refuses
the link with E062115 ("unverified email or phone") when the browser names
itself `HeadlessChrome`, even though the account's address is verified; the
helper opens Chromium under its ordinary Chrome name.

## Run it

Set `TEDIX_TEST_SIGNIN_EMAIL` in your environment to the designated test
account's address. Then run from the repository root with your Tedix selectors:

```sh
TEDIX_ORGANIZATION=org_tedix TEDIX_WORKSPACE=connect \
  bun scripts/connect-signin-check.ts --debug --screenshot-dir <dir>
```

Flags: `--email` (overrides `TEDIX_TEST_SIGNIN_EMAIL`), `--connect-url`,
`--organization-name` (default `Tedix`), `--scope`, `--debug`,
`--screenshot-dir`. It needs the Playwright package of `apps/os` and its
Chromium (`bun run --cwd apps/os test:browser:install`), runs headless, and
takes about two minutes.

## What it does

1. Starts the real OAuth flow for Connect with the public OpenCode client
   (CIMD, loopback redirect) and a fresh browser, so there is no Descope session.
2. Signs in on the consent page with the email code from the mailbox.
3. Answers the consent wizard (access level, organization, Authorize), or
   notes that Descope skipped it. A skipped screen gives a token with only
   `dci` that Connect checks against the person's newest live grant.
4. Exchanges the code (PKCE) and calls Connect with the token
   (`tools/call code`, `tedix.list_mcp_sign_ins`).
5. Ends every sign-in of that client (`tedix.revoke_mcp_sign_in`) and shows the
   old token is refused (401).
6. Signs in again and requires: the organization choice is shown, the token has
   `tedixSelectedOrganizations`, and Connect accepts it.
7. Ends that sign-in so the account is left signed out.

It uses the OpenCode client on purpose: it ends only the test account's
sign-ins of that client, so the Tedix CLI and Claude Code sign-ins that people
and agents use are untouched. A failure prints the text of the
screen it stopped on, and `--screenshot-dir` keeps a screenshot per step.

## Sign-in confirmation dialogs

`scripts/mcp-sign-in-confirm-check.ts` uses the same sign-in to check the
confirmation dialogs on `/account/authorizations` and in **Member sign-ins**
on the organization's `/admin/organization`. The test account must be an admin
of the organization; the script checks that first.

```sh
TEDIX_ORGANIZATION=org_tedix TEDIX_WORKSPACE=connect \
  bun scripts/mcp-sign-in-confirm-check.ts --screenshot-dir <dir>
```

Flags: `--email`, `--connect-url`, `--account-url` (default
`https://os.tedix.dev`), `--organization-url` (the organization's OS host),
`--organization-name`, `--debug`, `--screenshot-dir`.

It signs in once with an email code and keeps that browser session, so Tedix
OS opens as the test account. In the same session it creates two disposable
fixtures: an OpenCode sign-in and a Devin application authorization. Then:

1. On `/account/authorizations` it finds **End this OpenCode sign-in**, opens
   the dialog, checks its title and consequence, cancels, and shows nothing was
   sent and the token still works. It confirms and shows only that sign-in
   ended.
2. It signs OpenCode in again and, on `/admin/organization`, does the same for
   **End <test account>'s sign-in** in **Member sign-ins**, checking every
   other member's sign-in is unchanged.
3. On `/account/authorizations` it does the same for **Disable Tedix access
   for Devin**, and checks the other applications are unchanged.

A request guard aborts any end or disable request that does not name a
fixture. The test account is left with no fixture.

If Devin's sign-in is refused with `grant_missing` right after a run, the
provider still remembers its earlier consent; wait 15 minutes and run again.

## Table views in workspace chat

`scripts/chat-table-check.ts` checks, as the test account, that a table a
chat reply shows appears without Retry, that opening the chat again starts no
second reply, and that Retry still recovers a view that really failed to load.

```sh
TEDIX_ORGANIZATION=org_tedix TEDIX_WORKSPACE=connect \
  bun scripts/chat-table-check.ts --workspace <test workspace id> \
  --screenshot-dir <dir>
```

Use a workspace kept for these tests, never one where people work; the Work
Item that asks for the check names it. The script signs in with the email code and leaves the consent page before
answering it, so it adds no sign-in or authorization to the account.

In a fresh headless browser it:

1. Asks for a four-row split-payment follow-up table with example values and
   waits for the reply to finish. It passes when the table view shows four
   rows and no "This view could not be loaded" message. It approves nothing:
   if the reply asks for an approval, the run fails.
2. Opens the same chat in a new page and waits 20 seconds. It passes when the
   same single turn and four rows show, the page sends no new message or
   retry, and no new reply streams in after the chat history loads.
3. Opens the chat again with the view's load request dropped in the test
   browser only. The view shows "This view could not be loaded" with
   **Retry**; with the request allowed again, Retry shows the four rows.

Then it deletes the test chat. It writes `result.json` and four screenshots
to the screenshot folder; the account's address is masked in them. A reopen
or Retry failure prints which step failed and keeps a `failure.png`.

## Check 41284a23 (Work 8d1372da)

Run it after the API deploy that contains `5836478c58`. A pass is the check's
live result: after ending the only sign-in, signing in again shows the
organization choice and ends with a token Connect accepts.

## Limits

- It proves the sign-in path for this account and client. A person's
  `tedix login` or Claude Code sign-in uses the same Descope flow but is not
  exercised here.
- If the account already has a live sign-in of the OpenCode client that was
  approved with fewer than the `mcp:apps.admin` permission, the first sign-in
  inherits that grant (Descope skips the screen), cannot end it, and the
  script stops with Connect's "insufficient scope" refusal. End that sign-in
  from the account's Connected applications screen. The script always signs in
  with "All" and ends what it created, so only a manual sign-in can cause this.
- The test account also holds an old read-only sign-in of the Tedix CLI client
  from a first attempt at this check. The script does not touch it.
- The consent screens are read from their text. If the wizard changes, update
  `answerConsent` in the script.
