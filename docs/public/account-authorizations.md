---
sidebar:
  order: 44
title: "Account sign-ins and authorizations"
topic: "Connect and build"
resource_type: guide
description: "Review which apps can use Tedix on your behalf and end sign-ins you no longer use."
summary: "Review your app permissions, disable an app, or end an individual agent sign-in."
read_when:
  - Checking which apps can use Tedix on your behalf
  - Reviewing what a connected app is allowed to do
  - Ending an unused agent sign-in or disabling app access
visibility: public
---

# Account sign-ins and authorizations

Open **Connected applications** in your Tedix account menu, or go to
[Connected applications](https://os.tedix.dev/account/authorizations).
The page shows apps you've allowed to use Tedix on your behalf and the
individual agent installations signed in to your account. Use **Refresh**
to reload both lists.

## Check what an app can do

1. Under **Applications**, find the app, such as ChatGPT or the Tedix CLI.
   Check **Organizations** to see where you granted it access.
2. Expand a permission group to see the individual actions you approved.
   For example, **Read** lets the app view the data named in that
   permission; **Write** lets it make the changes described there.
   Use **Search permissions** if it appears.
3. Check the app's status. **Permission recorded** means Tedix has a
   record of your permission; it doesn't prove the app is signed in now.
   **Reconnect needed** means you need to reconnect from the app.
   **Connection not verified** means Tedix couldn't confirm the
   connection. **Access disabled** means the app's Tedix access is off.

To change permissions, reconnect from the app and review what it asks
for. For the CLI, run `tedix login`. Your organization's access rules
and [approval requirements](./approval-settings.md) still apply.

## End one agent sign-in

1. Under **Agent sign-ins**, find the installation you want to remove.
   Use the agent name, organizations, sign-in date, and **Last used**
   to distinguish entries with the same name. The device label is
   **App**, **Browser**, or **Device not reported**.
2. Select **End this sign-in**, then confirm with **End sign-in**.
   That installation needs to sign in again to use Tedix. Your other
   sign-ins keep working.

For example, if you no longer use an agent on an old computer, end that
installation's sign-in and keep the one you still use.

## Disable an app's access

1. Under **Applications**, find the app and select **Disable Tedix access**.
2. Confirm with **Disable access**. The app can no longer use Tedix on
   your behalf in any organization. Its entry shows **Access disabled**.

Disabling access doesn't delete sign-in details the app keeps elsewhere.
To use the app with Tedix again, reconnect from the app. To manage a
separate account that Tedix uses in another service, such as a calendar,
see [Connections](./connections.md).
