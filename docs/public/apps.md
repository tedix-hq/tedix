---
title: "Install and manage apps"
topic: "Platform"
resource_type: guide
description: "Find an app for your organization, connect an account, and review or change what the app can do."
summary: "A member’s guide to the app catalog, installed apps, accounts and tool permissions"
read_when:
  - Installing an app or connecting a provider account
  - Reviewing an installed app’s tools, changing its settings or removing it
visibility: public
---

# Install and manage apps

Open **Apps** in the Tedix OS sidebar. **Installed apps** (`/apps`) lists the
apps in the organization you’re viewing. Installation adds the app for that
organization; connecting an account gives it access to a provider such as Notion.

## Find and install an app

1. Check the organization name in the sidebar, then select **Browse apps**
   (`/explore/apps`). Apps under **Ready to add** work today. Search by name or
   narrow the full list with **All categories**. **No sign-in required** shows
   only the apps that work without an account.
2. Open the app’s listing and check the publisher and description. An app
   marked **Not available yet** cannot be added so far. If the listing
   includes a **Tools** tab, you can preview its tools.
3. Select **Add app**, check the app’s name, then confirm with **Add app**.
   If the app needs an account, choose **Connect your account** to continue.

## Connect an account

1. On **Installed apps**, select **Needs setup** to find apps waiting for an
   account. Choose **Connect** beside the app. The list shows what Tedix last
   recorded about each account; **Not checked** means nothing is recorded yet.
   Open the app to check its account now.
2. Check whose account you’re connecting. The **Only you** tab is for your
   personal connection. Use the **Organization** tab if you’re authorized to
   connect a shared account. Then select **Continue**.
3. Follow the provider’s setup prompts. If asked to sign in, check the account
   and review the requested permissions before granting access. Return to
   **Installed apps** and open the app by name. **Overview → App lifecycle**
   shows the account status and whether the app’s requirements are met.

## Review tools and permissions

On the app’s **Tools** tab, read each tool’s description, required permissions
(called _scopes_) and **Safety** label. For example, **Can change data** and
**Can delete data** tell you different things about what a tool can do.
Listing a tool doesn’t give someone permission to use it: their connected
account and the permissions granted to their client still apply.

To check whether the service is reachable and how many tools it currently
offers, select **Test connection** on **Overview**. The count on **Installed
apps** is a listing, not a live test.

## Change settings or remove an app

- **Edit app details.** Open **Settings** and find **Details**. Change the
  **Name**, **Description** or **Visibility** under **App details**, then
  select **Save changes**. If editing is disabled, ask someone with the
  **Update apps** permission to make the change.
- **Choose who can find it.** **Available in Chat and connected AI clients**
  controls whether Chat and your other AI tools can find the app. Turning it off
  keeps the app installed and leaves its account connection in place.
- **Remove the app for everyone.** Open **Settings → Danger** and
  select **Delete app**. This permanently deletes the installed app and its
  associated tools, adapters, content and analytics. To proceed, type the app
  name exactly as shown and select **Delete forever**. If you only want to
  stop using your own provider account, manage it under **Accounts → Only
  you** instead.
