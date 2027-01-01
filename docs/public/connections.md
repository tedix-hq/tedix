---
sidebar:
  order: 42
title: "Connections"
topic: "Platform"
resource_type: guide
description: "Connect, reconnect or disconnect an account and choose which tedis and agents can use it."
summary: "Personal and organization accounts, connection setup and access in Tedix OS"
read_when:
  - Connecting an app to your own or your team's account
  - Checking which tedis and agents can use an account
  - Fixing or removing a connection
visibility: public
---

# Connections

A connection lets Tedix use an account in another service. For example, you
can connect your calendar so an app can list your events, or an admin can
connect a shared account for the team. Tedix holds the sign-in or API key;
tedis and connected agents use the tools you allow without seeing the key.

## Choose the account owner

- **Personal:** In the sidebar, open **Connect → Connections**, then
  choose the **Only you** tab (`/account/connections`). Use this for your
  own account.
  Other members cannot use it. You can control which tedis and agents
  working for you can use it.
- **Organization:** In the sidebar, open **Connect → Connections**, then
  choose the **Organization** tab (`/admin/connections`). Use this for an account
  the team shares. If the account is view-only for you, ask an organization
  admin to manage it or give you access.

## Connect an account

1. Choose **Only you** or **Organization**. Open **Available to connect**,
   find the service and choose **Connect**. If the service is missing,
   browse **Apps** for an app that uses it.
2. Review **What Tedix can do with it** and choose **Continue**. If the
   service asks you to sign in, choose the intended account and review the
   permissions before approving them. If it uses an API key, enter and
   save the key in Tedix.
3. Back on **Connections**, check that the account shows **Connected**. Open
   its row to see the status, permissions and which apps use it under
   **Used by**.

## Choose who can use an account

Open the account row and find **Access → Who can use this account**.

- On a personal account, **Tedis, skills and connected agents working for
  you** allows those tools to use your account on your behalf. Turn it off
  to pick specific tedis and skill revisions. You can still use the
  account yourself (including from your signed-in chat and coding apps),
  while tedis and enrolled agents cannot use it in this mode.
- On an organization account, **Everyone in the organization** allows use
  under the organization's access rules. An admin can turn it off and
  pick specific tedis and skill revisions. Connected agents cannot use
  an account restricted this way.

A connected account has two lists: **Only this account** and **All accounts of
this app**. A tedi or skill needs to be allowed in both.

Choose **Save who can use this** after editing. When a selected skill changes,
the new revision keeps its access if it needs no more tools than before. If it
needs more, tick it again to allow it. If you turn off broad access and
select nothing, no tedi, skill or connected agent can use the account.
These settings do not expand the permissions the service grants, and some
actions still need [approval](./approval-settings.md).

## Let scheduled work use an organization account

A scheduled chat task, or a turn a tedi started, runs with nobody there to
approve anything. It can use a shared organization account only after an
organization owner or admin gives a standing permission for it:

1. Open the workspace and find the account under its connected sources.
2. Choose **Review automatic actions**, read the list and choose
   **Allow these actions**.

The run can then read the account and make those changes. The workspace's
highest approval mode must be **Auto**. Anything else is refused before it
reaches the service. Each change appears in the workspace activity.
**Withdraw permission** stops both reading and changing from the next run.
Personal accounts are never available to these runs.

Only actions your organization has set up for standing approval are listed.

## Reconnect an account

1. Set the status filter beside the search to **Needs attention** to find
   accounts with issues, or search for the account. Open its actions menu and choose
   **Reconnect**.
2. Review the account in the dialog and choose **Continue**. Sign in again
   with the original account, or save a new API key if the service uses
   one. This replaces the current sign-in or key, so apps that use the
   connection will use the updated credentials.
3. Return to **Connections** and check the status. If it still says
   **Limited access**, open the account to see which permissions are missing.
4. If a scheduled skill reads this account for you, give it access again.
   Open the workspace that runs the skill and find **Skills and schedules**
   in its resources. A skill that lost access says so and shows a **Renew
   access** button. Tedix never renews this for you, and a different account
   never takes over the permission.

## Disconnect an account

1. Open the account and check **Used by** to see which apps rely on it.
   For a shared account, coordinate the change with your organization admin.
2. In the account's actions menu, choose **Disconnect**, then confirm
   **Disconnect**. Tools that rely on that connection stop working until
   the account is connected again.

## Ask an agent about your connections

In a workspace only you can open, you can ask the workspace agent, or a tedi
answering there, which accounts are connected, which apps and tools are
installed, and what the app catalog offers. It can list the names of saved
secrets, but never sees a secret or part of one.

If the provider refuses a status check, or the status is unavailable, the
agent reports that separately from missing accounts. Follow **Check now** in
its reply to open the matching personal or organization account in Connections.
Choose **Check now** to retry. Checking does not change account permissions.

You can also ask it to turn an app tool on or off, make an app available to
agents, rename an account, or install an app. Each change shows a card and
waits for you to approve it, in every [approval mode](./approval-settings.md).
Your own role still decides what is allowed.

Signing in, giving consent, entering keys or secrets, disconnecting an account,
choosing who can use it, and deciding which tools run without asking stay with
you. The agent gives you a link to the page and tells you what to choose there.

## Check connections from the command line

The [Tedix CLI](./cli.md) can list the same connections and the events they
deliver. Add `--json` to any of these for a script.

| Command                                    | What it does                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| `tedix connections list`                   | List your apps and accounts with status, apps using each and last use         |
| `tedix connections accounts`               | List organization accounts with last use and agent and skill access (admins)  |
| `tedix connections accounts --stale`       | Show only accounts with no recorded use, or none in over 30 days              |
| `tedix events list`                        | List event subscriptions (calendar, GitHub, Gmail, Slack, MCP) and health     |
| `tedix events show <subscription-id>`      | Show one subscription's status, last notification, dispatch and error         |
| `tedix events disable <subscription-id>`   | Stop delivery and unsubscribe; asks first unless you add `--yes`              |
| `tedix events reconcile <subscription-id>` | Queue a calendar re-sync; asks first unless you add `--yes`                   |
| `tedix events webhook set <https-url>`     | Send your Tedix events to a webhook; `tedix events webhook delete` removes it |

Reading subscriptions needs settings write access. `disable` and `reconcile`
need settings admin access. `events webhook set` reads the receiver's signing
secret from `TEDIX_EVENT_WEBHOOK_SECRET`; run `tedix events --help` for the
supported event names.
