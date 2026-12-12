---
sidebar:
  order: 5
title: "First connection to Tedix Cloud"
topic: "Learning paths"
resource_type: tutorial
description: "Sign in to Tedix Cloud on a Mac or connect the CLI and check which organizations it can reach."
summary: "Choose the Mac or terminal setup and verify your connection"
read_when:
  - Connecting this computer to Tedix Cloud for the first time
  - Checking that the CLI targets the intended organization
  - Recovering a first login or gateway connection
visibility: public
---

# First connection to Tedix Cloud

If you want to use Tedix in a chat, [connect ChatGPT, Codex or Claude](./first-plugin.md).
To set up your computer, choose the Mac app or follow the terminal steps
below. You only need one path.

## On a Mac: use the Tedix app, no terminal

1. [Download and install Tedix](../desktop-app.md#download) for your Mac.
2. Open **Tedix** from Applications and choose **Sign in**. Complete the
   browser sign-in yourself, then return to the app.
3. Connect the apps you want or choose **Continue** to skip this step.
   Open **Check this Mac** from the Tedix menu to check your sign-in.
   You can [connect agents later](../desktop-app.md#use-tedix-cloud).

You can stop here. To explore without a Cloud invitation, choose
[On this Mac](../desktop-app.md#work-on-a-folder-on-this-mac) instead.

## Before you start

The terminal steps below check your connection without starting an AI task.
You need a [supported computer](../cli.md#supported-platforms), a browser
and membership in a Tedix Cloud organization or approval to create one.
[Request access](https://tedix.dev/contact/) if you need an invitation.

## 1. Install the CLI

On macOS or Linux, run:

```bash
curl -fsSL https://downloads.tedix.dev/install.sh | sh
```

Open a new terminal after the installer updates your shell profile, then check
the command and version:

```bash
command -v tedix
tedix --version
```

**Expected result:** the first command prints the installed `tedix` path and the
second prints its version. Windows installation is currently experimental; use
the instructions and limits in the [CLI reference](../cli.md#supported-platforms).

## 2. Sign in and choose the organization

In your own terminal, run the following command and complete the browser
sign-in yourself. Never share a password, token or browser cookie.

```bash
tedix login
```

On **Choose CLI permissions**, choose **Read only** for the check below.
Choose **Run tasks** if you need to run tasks or use connected apps, or
**Custom** to pick individual permissions. **All** includes organization
admin permissions. If you're setting up a chat app, follow its
[permission and consent steps](./first-plugin.md#2-sign-in-and-choose-your-organization).

Select **Choose organizations**, pick the organizations you need, then
select **Review access for 1 organization** (or the button showing your
selected count). Check the organizations and permissions on **Review CLI
access**, then choose **Continue sign-in**. When the browser says you're
signed in, return to your terminal.

The CLI prints the granted permissions, saved workspace name and gateway
address. A **CLI workspace** is a connection profile on this computer.
One Tedix Connect profile can cover several organizations. A workspace in
Tedix OS is where you keep chats, files and apps.

If you need a direct connection to an organization's own gateway, use
`tedix login ORG_SLUG` instead. Replace `ORG_SLUG` with the short name
your organization uses. Direct connections have separate profiles.

## 3. Verify the saved CLI profile

Run `tedix workspaces` to see saved profiles. Replace `CLI_PROFILE` below
with the name printed at sign-in.

```bash
tedix -w CLI_PROFILE auth status
tedix -w CLI_PROFILE orgs
```

Check the workspace, MCP URL and granted permissions in the first command's
output. For this sign-in, expect `selected source: stored-login`. The second
command lists your memberships. Look for a check mark and the profile name
beside your intended organization. Membership alone does not mean you
authorized that profile to use it.

## 4. Make one read-only live call

For a Connect profile, replace `ORG_SLUG` with the short name beside the
check mark. Use `-w` to choose the saved profile and `--organization` to
choose the organization for this command. For a direct profile, omit
`--organization ORG_SLUG`.

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG code \
  'async () => {
    const groups = await discover.list_namespaces({ countsOnly: true });
    const names = Object.keys(groups);
    return { count: names.length, sample: names.slice(0, 5) };
  }'
```

Look for a positive `count` and up to five tool groups in `sample`. This
checks that the gateway answers. Each tool still checks your permissions
when you use it.

## If it does not work

Start with the symptom you see.

### `tedix: command not found`

Open a new terminal so the installer's shell-profile change takes effect. If it
still fails, follow the [CLI PATH recovery](../cli.md#troubleshooting).

### The organization is missing in the browser

Ask the person who invited you to confirm your membership. If you still
need Cloud access, [request an invitation](https://tedix.dev/contact/).
After approval, repeat the sign-in with your own account.

### `auth status` names the wrong profile or gateway

Stop before sending work. Run `tedix workspaces`, then inspect the intended
profile with `tedix -w CLI_PROFILE auth status`. If it has no correct stored
login, repeat [sign-in](#2-sign-in-and-choose-the-organization) and check again.

### `selected source` is `none`

The selected profile has no usable saved login. Repeat the
[sign-in steps](#2-sign-in-and-choose-the-organization), then check the
profile again.

### The live call returns an authorization or connection error

Confirm the profile with `tedix -w CLI_PROFILE auth status`, then sign in to the
intended organization again if the login or granted scopes are wrong. In a
managed Cloud beta support channel, keep the CLI version, CLI profile name,
gateway host, and visible error. Do not include OAuth grants, browser cookies,
API keys, or private organization content.

For a public GitHub issue, include only the CLI version and a sanitized error.
Redact CLI profile, organization, and tenant names, the gateway host, credentials,
and private organization content.

## Next

- Get a useful result from [your first tedi](./first-worker.md).
- Read the [CLI reference](../cli.md) for update, rollback, and command help.
- Before a coding or research agent operates the organization, follow the
  [agent guide](../agent-guide.md).
