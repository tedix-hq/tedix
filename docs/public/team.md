---
sidebar:
  order: 65
title: "Manage tedis on the Team page"
topic: "Working with agents"
resource_type: guide
description: "Add a tedi, review its work and permissions, or retire it from Tedix OS."
summary: "A guide for organization admins using the Team page"
read_when:
  - Adding or retiring a tedi
  - Reviewing a tedi's permissions, tool use, memory, or email
visibility: public
---

# Manage tedis on the Team page

Open **Team** in Tedix OS and select **Tedis** to see your organization's
tedis. Search by name or filter by status, then select a name to open its
profile. **Members** and **Roles** are the other tabs on the Team page.

A tedi is an agent with its own identity in Tedix. Its settings, memory,
permissions, and work history carry across tasks. For example, a support tedi
can use the same instructions to draft replies each week. Your organization's
permissions and approval rules govern what it can do with those replies.

## Add a tedi

You need the **Create tedis** permission. If you don't see **Add a tedi**,
ask someone with that permission to add one for you.

1. In **Team → Tedis**, choose **Add a tedi**.
2. Enter a **Tedi name** and write **Instructions** about what it should help
   with. You can keep the suggested model or choose another allowed model.
3. Keep **Chat in Tedix only** to get started without a messaging app. You can
   connect Telegram later in the tedi’s **Settings**. To connect now, choose
   **Telegram**, enter the bot token, use **Test connection**, and review who can
   message the bot in direct messages and groups.
4. If you want a display name, preferred language, or time zone, open
   **Advanced options**.
5. Select **Add a tedi**. Use
   **Overview** on the new profile to check setup and health.

## Read a tedi's profile

| Tab             | What you can see or do                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Overview**    | Check setup and health, read its configuration, and see runtime and session activity.                                                            |
| **Permissions** | See what it may do, the checked work behind earned permissions, the tools available through its runtime apps, and its policy and change history. |
| **Tool use**    | Review recorded tool calls, errors, and behavior checks.                                                                                         |
| **Learning**    | Review skills, evidence from past work, proposed improvements, and changes to how the tedi runs.                                                 |
| **Memory**      | Explore what the tedi has saved, including its knowledge map and decisions.                                                                      |
| **Email**       | Manage mailbox addresses and sender rules and read inbox threads when a mailbox is set up.                                                       |
| **Settings**    | Change its display name, personality, model, channels, who can use it, and which apps are assigned. This is also where you retire it.            |

## Change what a tedi may do

Open **Permissions** on the tedi's profile. Find the activity and check its
current level, such as **observe only** or **act with prior approval**.
A signed-in organization owner can switch an activity on or off. The switch
saves the change and records it in the audit log. An owner grant is labeled
**Turned on by owner**. If an owner switches off an earned permission, it stays
on the record as **Earned, turned off by owner**.

To change the apps available to the tedi, open **Settings** and use
**Assign app** or edit an existing app assignment. Use **Who can use it** to
control who can chat with the tedi or select it in a workspace. For how
permissions and approvals apply to individual actions, see
[What an agent may do and who approves](./workers-and-governance.md).

## Pause or retire a tedi

To stop a tedi for a while, open **Team**, open the actions menu on its row and
choose **Pause**. It takes no chats, scheduled runs or new tasks until you
choose **Resume** in the same menu. You need permission to manage tedis.

While a tedi is paused, **Team** shows it as **Paused**. Its scheduled skills
show **Paused with** its name, and starting one by hand tells you to resume the
tedi first. The **Pause** control under **Email** is separate: it stops only
that email address.

To remove a tedi from service, open its **Settings**, find **Lifecycle**,
and choose **Retire tedi**. Read the confirmation and choose **Retire tedi**
again. Retirement requires the **Delete tedis** permission. It stops the
tedi and keeps its memory, past decisions, skills, files and history. If
workspaces, projects or schedules still depend on the tedi, Tedix says so.
Review those before you retire it.
