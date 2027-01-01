---
sidebar:
  order: 37
title: "Workspace templates"
topic: "Platform"
resource_type: guide
description: "Start a workspace from a template, share your own setup, and review template updates."
summary: "A guide to creating, sharing and updating workspaces with templates in Tedix OS"
read_when:
  - Starting a workspace from an existing template
  - Saving or sharing a workspace setup for others to reuse
  - Giving a new teammate a first-week list
  - Reviewing a new version of a workspace template
visibility: public
---

# Workspace templates

Use a template to start a workspace with the apps and setup your team
already uses. In Tedix OS, open **Settings → Templates** to find one. You
can also save your own setup for others to reuse and decide when to update
a workspace you started from a template.

## Start from a template

1. In **Templates**, open **My templates** and select a published
   template from your organization. To use one shared by another
   organization, choose **Explore** and find its card.
2. Read **What will be added**. If you see a **Setup check**, follow it
   to choose any required resources, such as a calendar. If it says a
   connection needs consent after creation, connect it before using
   the app that needs it.
3. Enter a workspace name and click **Create workspace**. When Tedix
   confirms it was created, click **Open app** to go straight to the app
   if the template installed one app. **Open workspace** is always available.

### What a template adds

The setup depends on the template. It can add apps, starter files, saved
instructions called skills, and a tedi to maintain the workspace. For
example, a delivery review template could add a review app and a sheet
with the right columns, ready for your own deliveries.

Each workspace gets its own apps and app data. The original workspace's
chats, private files, app data and connected accounts don't come with it.
If an app needs a resource from a connected account, use a resource your
organization or your own account can access.

## Save a workspace as a template

1. Open the workspace you want to reuse. In its header, open the
   three-dot **Workspace actions** menu and choose **Save as template**.
2. Enter a **Template name** and click **Save template**. When you
   see **Template saved**, click **Done**.
3. Go to **Templates → My templates**, open the draft, and check what
   it includes. Click **Publish** to make it available in your organization.

The draft uses the current saved versions of the workspace's active
apps, leaving unfinished app edits behind. If an app uses a workspace
sheet, the template can keep its column headings so the new workspace
gets a sheet ready to fill in. The existing rows stay in the original
workspace when you save from this menu.

You need permission to save and publish templates. If Tedix refuses an
action, ask your organization admin who can do it.

## Give a new teammate a first-week list

Save the list once, then start it for each person who joins.

### Make the list

1. In a workspace, write the tasks, such as "Read the handbook" and "Set
   up your tools". Add any documents the new teammate should get.
2. Open **Workspace actions → Save as template** and turn on **Choose
   starter documents and tasks**.
3. Tick each task. Set **Due on day** (day 1 is their first day), and if
   useful a **Handbook section link** (a web address or a `/outputs/…`
   path) and a **Person to ask**. Leave the day empty for a task without
   a date.
4. Save, then publish the draft in **Templates → My templates**.

### Start it for someone

Invite the person to your organization first. Then open the template, enter
a workspace name, their **Start date** and a **Buddy**, choose them under
**New teammate** and click **Create workspace**. Only an owner or admin can
choose a teammate. Each task is theirs, accepted and dated from the start
date. Without a teammate, the tasks stay unassigned suggestions.

The new teammate finds their own tasks under **Your tasks** on Home. To
finish one, they open it and click **Hand in**; an owner or admin then
completes it or sends it back. To see what is still open, follow **See their
open tasks**, or filter **Work** by owner.

Starting a list gives nobody access to anything. Each task says whom to ask
when access is missing: the task's person to ask, or else the buddy. The list
does not hide anything either: the workspace and its tasks follow your
organization's usual [access rules](./workspaces.md#work-access-in-chat), so
teammates can see them. Keep private notes out of the list.

## Share a template in the gallery

1. In **Templates → My templates**, open a published template. Before
   sharing, check that its name, description and everything it includes
   are suitable for people outside your organization.
2. Under **Gallery**, click **Publish to gallery**. Other organizations
   can now find the template in **Explore**.
3. To send it to someone, copy the **Share link** from its card in
   **Explore**. They can open the link to preview it, then choose
   **Use this template** and sign in to create a workspace.

**Remove from gallery** takes the listing down. It does not remove copies
people have already created in their own organizations.

## Update a workspace from its template

When a newer version of the template is available, open the workspace
and click **Update available** in its header or in **Workspace actions**.

1. Read **What changes** to see which apps or requirements will change.
   If Tedix says the update can't be applied yet or that someone needs
   to approve, read the reasons before continuing.
2. Click **Apply update** when you're ready. The update can add or
   change apps. Apps removed by the template are archived. Your
   documents, app data and chats stay in the workspace.

To keep your current setup instead, choose the button for your current
version, such as **Stay on version 1**. Tedix stops showing that update and can
offer a later version when one becomes available.

A workspace created from **Explore** uses a copy of the template in your
organization. Changes made by the original publisher do not automatically
update that copy.

## Ask the chat to do it

You can ask in a workspace chat instead of using the menus. For example:

- "What gallery apps could track our deliveries?" The agent describes a
  gallery app and what it needs, then adds it to this workspace.
- "Start a workspace from our delivery review template."
- "Is there an update for this app's template?" The agent prepares the
  update as a draft for you to review.
- "Turn on the daily run for this app."

The agent acts with your own access. Creating a workspace from a template,
publishing or sharing a template, archiving or deleting one, and turning
an app's automatic run on or off always wait for your answer on a card,
whichever approval mode the chat uses. The agent reads and changes your
organization's own templates only in a workspace nobody else can open.
