---
sidebar:
  order: 43
title: "Runtime profiles"
topic: "Platform"
resource_type: guide
description: "Create, publish and restore runtime profiles in Tedix OS, and see which model settings a tedi uses and when a change applies."
summary: "What a runtime profile controls for a tedi, how an organization admin creates a profile and publishes versions, and how a change reaches a tedi"
read_when:
  - Choosing which model a tedi uses for chat, scheduled work or observation
  - Creating or publishing a runtime profile version
  - Restoring a tedi to an older runtime profile version
visibility: public
---

# Runtime profiles

A runtime profile is a saved set of runtime settings for tedis. Its main job
is to choose the model a tedi uses. You manage profiles on the **Runtime
profiles** page for your organization. Choose **Settings**, then choose
**Runtime profiles**. The page address is `/admin/runtime-profiles`.

## What a profile controls

A profile's config holds a **model policy**. The policy names the model for
each kind of turn a tedi takes:

- **Chat** (`chatModelRef`): replies in conversations. Chat is also the fallback
  for other kinds of turn.
- **Scheduled work** (`cronModelRef`): cron and scheduled runs. If it is not
  set, the chat model is used.
- **Observer** (`observerModelRef`): the post-turn reviewer that reads what a
  tedi did.
- **Synthesis** (`synthesisModelRef`, optional): tool-free reasoning. If it is
  not set, the chat model is used.
- **Generation** (optional): reasoning and token settings for the chat model.

If a tedi has no profile, or the profile names no model for a turn, the runtime
uses its default model.

Tool access and spending or iteration limits are not part of a profile's
model policy. They are set on each tedi. Changing a profile does not change
which tools a tedi may use or how many runs it may take.

Each profile has a name, a short slug, an optional description and a
**Config (JSON)** field. The config is JSON text. The model policy sits under
the key `modelPolicy`.

## Read the list

The table shows each profile's name and description, its **Status** (Active
or Archived), its **Version** and when it last changed. **System Default** is
the built-in profile and shows a **Built in** badge. You can view its versions,
but only profiles your organization owns can be edited, published or
archived.

Use **Search by name or description** to narrow the list. Choose a profile's
name to open its versions. Choose **More actions** on a row for **Versions**,
**Publish version** and **Archive**. The last two appear only for an active
profile your organization owns.

## Create a profile

1. Choose **New runtime profile**.
2. Enter a **Name**, a **Slug** and an optional **Description**.
3. Enter the **Config (JSON)** with the model policy.
4. Choose the create button at the bottom of the dialog. The profile starts at
   version 1.

The button stays disabled until you enter a name and the config is valid JSON.

## Publish a new version

Each saved version is never edited. A change creates a new version.

1. Choose **More actions** on the profile, then **Publish version**.
2. Edit the config. You can also fill in **What changed (optional)** to say
   what changed.
3. Publish. The new version gets the next number and becomes the version new
   pins use. Existing tedis keep the version they use now.

If someone else published a version while you were editing, the save is
refused. Reload the page, read the new version and try again.

## Compare and restore versions

Choose a profile's name, or **More actions**, then **Versions**. The list shows
the newest version first. Each row shows its change summary and when it was
published.

- An **In use** badge marks a version that a tedi is pinned to.
- A **Restored** badge marks a version copied from an older one.
- Tick two versions to see what changed between them.

To move a tedi back, choose **Restore** on an older version. The restore is
published as a new version and the tedi that uses the current version moves to
it. Other tedis keep the version they use. The confirmation lists the changes
from what the tedi uses today.

## Assign a profile to a tedi

A tedi is pinned to one version of a profile, not to the profile as a whole.
The pin is recorded in the tedi's **Pin history**, which shows when the tedi
was pinned to a runtime profile, policy pack or workspace template set.

A profile reaches a tedi in one of two ways:

- **Restore** on the Versions list moves the tedi that uses the current
  version to an older version.
- A tedi can also be rebound to a profile version by an operator through the
  API. The tedi settings screen does not have a picker for it.

Publishing a new version does not move any tedi. Until a tedi is pinned to the
new version, it keeps the version it uses.

## When a change takes effect

- **Publishing or restoring** saves a new version right away. A tedi uses the
  model of the version it is pinned to, starting with its next turn.
- **Tedis on other versions** are not affected. Their pins stay on the version
  they use now.
- **Archiving** a profile stops it from being used. If tedis still use the
  profile, Tedix lists them. Confirming the archive acknowledges that list.
  Archive only after you have moved those tedis to another version.

## Before you change a profile

1. Open **Versions** and check which tedis use the current version.
2. Publish the new version, or restore an older one.
3. Check the next run of an affected tedi on the **Usage** page, which shows the
   model each run used.
4. Archive a profile only when no tedi uses it.

## Related pages

- [Policy packs](./policy-packs.md) set the rules a tedi follows, such as how
  much work it takes at once.
- [Add your own model keys, gateways and spend limits](./providers.md) set up
  the models a profile can name.
- [Read the Usage page: runs, models and cost](./usage.md) shows which model
  each run used.
- [Review who did what in the audit log](./audit-log.md) records publications
  and restores.
