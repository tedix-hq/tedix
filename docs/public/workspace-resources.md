---
sidebar:
  order: 38
title: "Workspace resources"
topic: "Platform"
resource_type: guide
description: "What a workspace can hold in its Attached resources list, how to attach or remove a resource, what the availability labels mean, and who can see them."
summary: "A member's guide to the workspace Attached resources panel: repositories, files, calendars and accounts from connected apps"
read_when:
  - Attaching a repository, file, calendar or account to a workspace
  - Removing a resource or switching it to a shared or personal connection
  - Reading an availability label such as Reconnect app or Connect app
  - Checking who can see or change a workspace's resources
visibility: public
---

# Workspace resources

A resource is something from a connected app that a workspace can use: a code
repository, a Google Drive file or folder, a document or spreadsheet, a
calendar, or an account. Attaching it to a workspace tells the workspace's
agents and apps where to look. It does not copy the resource into Tedix: the
original stays in the connected app.

Attaching a resource does not give anyone new permission. Agents still need
the required permission, and changes still wait for approval. See
[What an agent may do and who approves](./workers-and-governance.md).

## What a workspace can hold

The **Attached resources** list shows what is attached, with a count. Each row
shows the resource name, its app, its type, and whether it uses a **Shared
account** or **Your account**. A Google Drive row also says **Read-only** or
**Read and write**.

You can attach these types:

- **Code repository.** A repository such as one on GitHub. Add its
  repository name and GitHub App installation ID to start work on it from the
  workspace (see [Start repository work](#start-repository-work)).
- **Document** and **Spreadsheet.** A document or sheet in a connected app.
- **Research account.** An account the workspace's agents use for research.
- **Other resource.** Any other type the connected app supplies. Choose it,
  then type the type name the app uses, for example `folder` for a Google
  Drive folder. For Drive, see
  [Connect a Drive file or folder](./workspaces.md#connect-a-drive-file-or-folder).
  A Drive folder row gets **Browse files** and a Drive file row gets
  **Preview file** once its label reads **App connected**.
- **Calendar.** Added with **Choose calendar**, which lists the calendars an
  account can read.

Documents, sheets and slides made in Tedix appear here too, labeled as
Tedix outputs. Open and edit them in [Files](./files.md).

The panel also lists skill proposals and links to skills for the workspace.
Those are covered in [Skills](./skills-page.md).

## Find the panel

Open a workspace, then use either entry point:

- In the workspace's **Files** panel, choose **Overview**. On a phone, tap
  **Files** to open that panel first. Under **Connected sources**, choose
  **Add source** to open the **Add a connected source** dialog.
- With a file or app open, open **Workspace actions** and choose
  **Connections**. The panel is under **Attached resources**.

## Attach a resource

1. Connect the app first. If **Choose a connected app** has nothing to pick,
   the dialog says to connect one in **Connections**. See
   [Connections](./connections.md). You can also open **Manage connected apps**
   at the bottom of the panel.
2. In **Attached resources**, choose **Attach resource**.
3. Under **Connected app**, choose the app and the account: a **Shared
   account** for the organization or **Your account** for your own sign-in.
4. Under **What are you attaching?**, choose **Document**, **Spreadsheet**,
   **Code repository**, **Research account** or **Other resource**.
5. For Google Drive, choose **Drive access**: **Read-only** (the default) or
   **Read and write**. Read and write does not bypass approval.
6. Enter the **Resource ID**, copied from the connected app. A name or web
   address cannot replace it.
7. Optional for a GitHub repository: open **Repository work setup** and enter
   the **Repository name** (`owner/repository`) and the **GitHub App
   installation ID**. Enter both or neither.
8. Enter **Name in this workspace**, then choose **Attach resource**.

If it fails, the dialog says "The resource could not be attached." Check the
ID and that the account can reach the resource, then try again. Attaching a
resource you removed earlier brings it back.

To attach a calendar, choose **Choose calendar**, select an account, then
select a calendar it can read.

## Change which account a resource uses

When the same app is connected both as a shared account and as your own,
a row shows a button such as **Use shared connection** or **Use your
connection**. Choose it to switch the resource to that account.

A resource on your own account also shows **What this workspace's skills may
do with it**: **No access**, **Read**, or **Read + organise**. Only the
account's owner can change this, and it never sends or deletes.

## Start repository work

A GitHub repository with its repository name and installation ID gets a
**Start repository work** button. It is available when the label reads **App
connected**. Choose a tedi that has matching GitHub App access, a linked
project, a task and what "Done when" means, then choose **Create and start**.

A chat opens in this workspace. It shows the task and how far the run is, and
the result is posted there when the tedi finishes.

## Remove a resource

1. Find the resource in **Attached resources**.
2. Choose **Remove**.
3. In **Remove “name”?**, choose **Remove resource**.

Removing detaches the resource from this workspace only. It stays in the
connected app and in any other workspace that uses it. If someone else changed
the resource first, reload and try again.

## What the availability labels mean

Each row has a label showing whether the workspace can use the resource right
now. Hover over it, or read the red line under the row, for the reason.

| Label                          | What it means                                                                                   | What to do                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **App connected**              | The app is connected. Access to the exact resource is checked when it is used.                  | Nothing.                                           |
| **Reconnect app**              | The connection has expired.                                                                     | Reconnect the app in **Connections**.              |
| **Connect app**                | The app is not connected, or the account or its permissions changed.                            | Connect the app again in **Connections**.          |
| **Could not check connection** | Tedix could not check the connection just now.                                                  | Reload and try again.                              |
| **Unavailable**                | This resource cannot be used here, for example a personal resource that only its owner can use. | Ask its owner, or attach it with a shared account. |
| **Connection not checked**     | No check has run yet.                                                                           | Reload the panel.                                  |

**App connected** means the connection works. It does not prove you can open
that particular file or repository.

## Who can see and change them

- **See.** Anyone who can open the workspace sees its attached resources.
  A workspace open to the organization shows them to every member. A private
  workspace is not open to the whole organization, so only people who can
  open it see them. Organization owners
  and admins can inspect any workspace read-only; see
  [Inspect and archive workspaces](./workspace-administration.md).
- **Attach, remove and switch accounts.** This takes permission to build in
  the workspace. If **Attach resource** or **Remove** is refused, ask a
  workspace owner or your organization admin.
- **Personal accounts.** A resource on **Your account** uses the sign-in of
  the person who attached it. Only that person's own chats can read it, and
  only that person can change what the workspace's skills may do with it.
- **Shared accounts.** These use the organization's access settings. See
  [Connections](./connections.md).

The list shows resource names, apps and types. It never shows the secrets of a
connected account.

## Related

- [Workspaces](./workspaces.md)
- [Connect and manage personal and organization accounts](./connections.md)
- [Open, version, share and export files in Files](./files.md)
