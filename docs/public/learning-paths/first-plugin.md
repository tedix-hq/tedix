---
sidebar:
  order: 4
title: "Use Tedix in ChatGPT, Codex and Claude"
topic: "Learning paths"
resource_type: tutorial
description: "Connect a chat or coding app to Tedix Cloud, choose what it can do and check the connection."
summary: "Connect an app, choose permissions and verify your account and organization"
read_when:
  - Using Tedix from ChatGPT, Codex, Claude or Claude Code for the first time
  - Choosing which host to connect to Tedix
  - Recovering a plugin install or host sign-in that does not work
visibility: public
---

# Use Tedix in ChatGPT, Codex and Claude

Connect an app you already use to Tedix Cloud. Start by checking your
account, then decide whether the app should read tasks or carry them out.
Your organization's access rules still apply.

## Before you start

You need membership in a Tedix Cloud organization.
[Request an invitation](https://tedix.dev/contact/) or
[try a folder on your Mac without an account](../desktop-app.md).

Sign in through the browser yourself. Never paste passwords or tokens into
chat. If your app asks for a connection address, use this one.

```text
https://connect.mcp.tedix.dev/mcp
```

## 1. Pick your host

Follow just the section for your app. On a Mac, you can also
[connect apps from Tedix Desktop](../desktop-app.md#use-tedix-cloud)
without a terminal. A custom connector gives your app access to Tedix
tools. The full plugin also includes skills, which are instructions for
using those tools.

### Claude chat and Cowork

In Claude's settings, open **Connectors**. Add a custom connector named
**Tedix** and paste the address above. Look for Tedix in the connector
list and sign in. The connector reaches Tedix Cloud. It cannot connect
to your local Tedix installation.

### ChatGPT on the web

Open **Plugins** in your ChatGPT workspace. If Tedix is already there,
open it and sign in. If the workspace allows custom MCP servers, you can
add Tedix yourself.

1. Choose **+ → Add custom MCP server**.
2. Enter **Tedix**, paste the address above and keep **OAuth** for sign-in.
3. Review the warning. If you agree, choose **Create as a plugin** and sign
   in to Tedix.

This adds a connection for your workspace. If the option is missing, check
with your workspace administrator or use the desktop instructions below.

### Claude Code

In a terminal, run:

```sh
claude plugin marketplace add tedix-hq/tedix-plugins
claude plugin install tedix@tedix-plugins --scope user
```

Then, inside Claude Code, open `/mcp`, select the Tedix server, and sign in.
Use a current Claude Code release (2.1.274 or later); older versions cannot
talk to the Tedix gateway.

**Expected result:** `/mcp` shows the Tedix server as connected.

### Codex and the ChatGPT desktop app

**ChatGPT desktop.** In the Plugins Directory, select the Tedix marketplace
if available, enable **tedix** and start a new **Work** chat. If you cannot
find it, [use the Tedix Mac app](../desktop-app.md#use-tedix-cloud) or
follow the Codex setup below.

**Codex.** In a terminal, enable the protocol version Tedix uses.

```sh
codex features enable mcp_2026_07_28
```

Restart Codex, then install the plugin and sign in.

```sh
codex plugin marketplace add tedix-hq/tedix-plugins
codex plugin add tedix@tedix-plugins
codex mcp login tedix
```

Check that `codex mcp list` shows `tedix`.

### Developers: the CLI

To use Tedix directly in your terminal, [connect the CLI](./first-connection.md).
The CLI and each app have separate sign-ins.

## 2. Sign in and choose your organization

When your app opens the browser, sign in to Tedix. On **Choose permissions**,
pick the access you need. On a new connection, nothing is chosen for you unless
the page offers **Minimal**.

- **Read only** lets it read the data covered by the listed permissions.
  Choose this to look up existing tasks if Work access is listed.
- **Run tasks** adds permissions to make changes and use connected apps.
  Review the list before choosing it to delegate work or save a result.
- **Custom** lets you select individual permissions. **All** can include
  administration when offered.
- **Minimal**, if the page offers it, lets the app identify your account and
  find your organizations and workspaces. It cannot read your tasks or
  documents.

Click **Choose organizations**, select the organizations you want this
app to use, then click **Review access**. If the list looks right, choose
**Authorize** and return to the app. When reconnecting, check the selection
again. The app can request more access than it already has.

### What Tedix can see

When your app calls a Tedix tool, it sends the details needed for that
request. The tool can return information from the selected organization
to your app. Check what you are sharing before asking it to use private
material. To disconnect, remove the plugin or connector in that app.

## 3. Say hello

Start a new chat with Tedix enabled. Try this with any access level.

> Which Tedix account am I using, and which organizations can this
> connection see? Check only the connection. Do not start a task.

Check the account and organization against your invitation. If either is
wrong, reconnect before sharing project details.

With **Read only** and Work access, try “Show me up to three open tasks
in my Tedix project and link to each one.” Name the organization and
project. An empty list can be correct. If access is denied, check the
permissions in this app before trying again.

With permission to **Run tasks**, follow [Give an agent a task and find its result](./first-worker.md)
and check who produced the answer.

## Optional: local hooks with the Mac app

If you use Codex or Claude Code on a Mac, the [Tedix Mac app](../desktop-app.md)
can install a copy of the plugin that also has local hooks. The plugin that
`tedix setup agents` installs has none. Hooks can add project instructions when
a session starts. They need the Tedix CLI. [Review what each hook reads and shares](../cli.md#set-up-codex-and-claude-code)
before turning it on.

## If it does not work

Start with the symptom you see.

### The assistant does not know Tedix

The plugin is not enabled in this chat. Turn it on in the app you are using,
then start a new chat; an open chat does not pick up a new plugin. In Claude chat and Cowork,
check that the Tedix connector is added and turned on.

### `Not logged in` or an authorization error

If the account check fails, sign in through the connector in Claude or
ChatGPT, `/mcp` in Claude Code, or `codex mcp login tedix` in Codex.
If the account check works but a task is denied, check the selected
organization and the permission the app needs. Reconnect in the same app
to review access.

### Your organization is missing in the browser

Cloud access and organization membership are separate. Ask the person who
invited you to confirm your membership. If you have no Cloud access yet, request
it through the [contact page](https://tedix.dev/contact/) and wait for beta
admission. No one can fix this by sending you a token.

## Reference

- [Claude chat and Cowork guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/claude.md)
- [Claude Code guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/claude-code.md)
- [Codex and ChatGPT guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/chatgpt-codex.md)
- [tedix-hq/tedix-plugins](https://github.com/tedix-hq/tedix-plugins), the
  published plugin and marketplace
- [Give an agent a task and find its result](./first-worker.md) for your first result with a tedi
