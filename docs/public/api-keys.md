---
sidebar:
  order: 45
title: "Manage API keys"
topic: "Connect and build"
resource_type: guide
description: "Create a scoped key for a script or service, replace or revoke it, and see when it was used."
summary: "A guide for organization admins managing Tedix API keys"
read_when:
  - Giving an unattended script or service access to the Tedix API
  - Rotating or revoking an organization API key
  - Checking when a key was last used or who changed it
visibility: public
---

# Manage API keys

Use an API key when a script or service needs to call the Tedix API without
a person present. For example, a scheduled report can use its own key
with permission to read analytics. Sign in with your own account when
you work in Tedix OS or use the [CLI interactively](./cli.md), so the work
uses your permissions and is attributed to you.

Organization owners and admins manage keys in **Settings → Connections →
API keys** (`/admin/api-keys`). Check that you are in the organization the
script or service should access.

## Create a key with limited access

1. Choose **Create key**. Give it a **Name** that identifies the script or
   service, and choose **Test** or **Live** under **Environment**.
2. Under **Scopes**, keep only the permissions the service needs. The form
   starts with **Read apps** and **Read analytics** selected. For a
   scheduled analytics report, clear **Read apps** and leave **Read
   analytics** selected. Select at least one scope, and add write access
   only if the service needs to change something.
3. Set an **Expiration date** if the service only needs temporary access.
   If the service calls from fixed addresses, use **Allowed IP ranges** to
   restrict where the key can be used. Press Enter or use a comma to add
   each range, such as `192.0.2.10/32`.
4. Choose **Continue to summary**. Check **Permissions** and the other
   settings. Choose **Edit token** to make changes, or **Create token** to
   issue the key. Verify your identity if prompted.
5. Copy the key into the service's secret store before choosing **Done**.
   Tedix shows the full key only once. Keep it out of source code, logs and
   chat.

## Rotate or revoke a key

To replace an active key, open its row's actions menu and choose **Rotate**,
then **Rotate key**. Verify your identity if prompted. The current key
keeps working for 24 hours after you rotate, so services can switch
without an outage. Copy the new key before closing the dialog, update each
service's secret within those 24 hours, and check that each service can
make its usual request with the replacement.

Rotating does not cut off a leaked key: anyone holding it can keep using
it for 24 hours. If a key may have leaked, choose **Revoke** instead.

If a key is no longer needed or may have leaked, choose **Revoke** in its
row's actions menu, then **Revoke key**. Revoking stops the key from
working immediately. The record stays in the list as **Revoked**; use the
status filter to find it. If the service still needs access, create a
separate key with only the scopes it needs.

## See when a key was used

On **API keys**, check **Last used** on the key's row. **Never** means
Tedix hasn't recorded any use. The timestamp may take a moment to update
after a request.

In **Settings → History → Activity log**, filter **Resource type** to
`api_key` to find key management events such as creation, rotation and
revocation. For actions that Tedix audits and that a key performed, the
actor is shown as **API key**. Use the key's actor ID to filter those
events; the activity log is not a list of every request made with the key.
See [Review the audit log](./audit-log.md) for filter and event details.
