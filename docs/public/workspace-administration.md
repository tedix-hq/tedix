---
sidebar:
  order: 42
title: "Inspect and archive workspaces"
topic: "Working with agents"
resource_type: guide
description: "As an organization owner or admin, list every active workspace, inspect one read-only for an hour, see who it is open to, and archive or restore it."
summary: "A guide for organization owners and admins using Inspect workspaces and the workspace archive"
read_when:
  - Finding a workspace in your organization, including a private one
  - Checking what a workspace holds before you archive or restore it
  - Reviewing who has inspected a workspace
visibility: public
---

# Inspect and archive workspaces

Organization owners and admins can look into any active workspace in their
organization. The **Inspect workspaces** page lets you open a workspace
read-only, even a private one. Each visit is recorded in the activity log,
and the workspace's members can see that an admin looked at it.

Archiving a workspace is done from the workspace list, not from the
inspection screens. Archiving hides a workspace and keeps its contents.
Restoring brings it back.

Only an active organization owner or admin can list or inspect workspaces.
Other members are refused.

## What the page shows

The inspection screens show a workspace's name, whether it is private, and
who owns it. They do not list every member or show how much storage a
workspace uses. Use the Access column to see who can open a workspace:

- **Open to the organization** means every member can open it.
- **Private · name** means the workspace is not open to the whole
  organization. The name is the workspace's owner.

The list includes only active workspaces. An archived workspace does not
appear here. Restore it first, then inspect it.

## List all workspaces

1. Open **Settings**.
2. Choose **Inspect workspaces**. The page address is `/admin/workspaces`.
3. Read the list. Each row shows the workspace name and its Access.

If the list is empty, the organization has no active workspaces yet.
If the list cannot load, choose **Retry**.

## Inspect one workspace

1. On **Inspect workspaces**, find the workspace.
2. Open the row's **Actions** menu (the **⋯** button at the end of the row)
   and choose **Inspect**.
3. In the dialog, optionally type a reason, up to 500 characters. The reason
   is kept in the activity log. Choose **Start inspection**.

The dialog warns you that the visit is recorded. The workspace's members see
that an organization admin inspected it.

The workspace opens with a banner: **Inspecting read-only. Your visit is
recorded.** You cannot change anything or send messages there. The
inspection ends one hour after you start it. When it ends, go back to
**Inspect workspaces** and start again to keep looking.

Use the tabs to look at the workspace:

- **Files** lists up to 100 files and documents. Select one to read its
  content. Uploaded files are not shown while you inspect. Files made from a
  person's connected accounts may not open.
- **Apps** lists the apps in the workspace. They are listed only and cannot
  be run, because running one would act as the workspace's members.
- **Chat** lets you pick a conversation and read it. You cannot send a
  message.
- **Activity** shows the recent outputs and runs. Above the list, **Inspections
  by organization admins** shows when each admin inspected the workspace and
  who it was.

To leave, choose **Back to workspaces**.

## Archive a workspace

Archiving hides the workspace and stops its shares and apps. It deletes
nothing.

1. Open **Workspaces**.
2. Find the workspace, then open its **⋯** menu, or right-click the row, and
   choose **Archive**. You can also archive from the workspace's own header.
3. Read the dialog and choose **Archive workspace**.

The dialog lists what happens:

- **What stops:** the workspace is hidden from **Workspaces**. Its share and
  invite links stop working, and its apps stop running.
- **What is kept:** its documents, apps, files and chats, with their history.

## Restore an archived workspace

1. Open **Workspaces** and choose the **Archived** view.
2. Find the workspace, open its **⋯** menu, and choose **Restore**.

A restored workspace returns with its documents, apps and resources as they
were. Archiving stopped its share and invite links, so check whether they
still work after you restore it, and create new ones if needed.

In Tedix OS, permanent deletion is in the **Archived** view. Owners and admins
can delete a shared workspace or their own private one. Other members can delete
only their own private workspaces. You can also ask the workspace agent in a
chat, or your own tedi that can build in that workspace and has permission to
delete, to do it. The deletion waits for approval first. A chat others can open
cannot delete a private workspace.

Use deletion only for a test workspace. Deletion removes its member list, invite links, and its
apps with their saved versions. Its documents and files, chats, skills,
schedules, projects and run records are kept. The delete is refused while a share link is still active, so revoke
those links first.

## Limits

- The inspection screens do not show a workspace's member list or how much
  storage it uses.
- Archived workspaces are not in the inspection list.
- The archive and restore controls appear in the places described above. They
  are not on **Inspect workspaces**.

## Related guides

- [Keep chats, files and apps together in a workspace](./workspaces.md)
- [Review who did what in the audit log](./audit-log.md)
- [Add and manage tedis on the Team page](./team.md)
