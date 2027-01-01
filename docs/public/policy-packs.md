---
sidebar:
  order: 42
title: "Rules for tedis"
topic: "Platform"
resource_type: guide
description: "Create, review, publish and activate policy packs in Tedix OS, and see how a pack changes what a tedi may do."
summary: "What a policy pack is, how an organization admin publishes a version and activates it for one tedi, and how to archive a pack"
read_when:
  - Changing the rules a tedi follows
  - Activating a policy version for one tedi
  - Checking which tedis use a policy pack before you archive it
visibility: public
---

# Rules for tedis

A rule set (the API and CLI call it a policy pack) is a saved set of rules that
decides what a tedi may do. It holds settings such as how much work a tedi may take on, which low-risk
changes it may make without asking, and which tools it may use without a
review. You manage them on the **Rules for tedis** page for your organization.

To open the page, choose **Settings**, then choose **Rules for tedis** under
**Organization**. The page address is `/admin/policy-packs`.

## What a rule set is

Each rule set has a name, a short name, an optional description and its
**rules**. The rules are JSON text. Common
sections include `governancePolicy`, which sets autonomy and tool-write
approval, and `workItemConcurrency`, which limits how many delegated runs a
tedi takes at once. Other sections cover cron, gating, assignment and prompt
behavior.

Every change creates a new **version**. A version is never edited after it is
published. Older versions stay in the list, so you can always see what a tedi
followed before.

A rule set's **Owner** column shows one of two values:

- **This organization**: your organization owns the pack. You can publish a
  new version, activate a version, or archive it.
- **Shared by Tedix**: Tedix owns the pack. You can view its versions, but you
  cannot publish, activate or archive it from your organization's page.

Your organization's rule sets cannot set model authority. Only Tedix's shared
ones can.

## Review the list

The table shows each rule set's name and description, its **Status** (Active or
Archived), its **Owner** and when it last changed. Use **Search by name** to
narrow the list.

Choose **More actions** on a row to see its actions:

- **Show versions** opens the versions list for the rule set.
- **Publish version** adds a new version. It appears only for an active rule set
  that your organization owns.
- **Archive** stops the rule set from being used. It appears only for an active
  rule set that your organization owns.

## Create a rule set

1. Choose **Create a rule set**.
2. Enter a **Name** and an optional **Description**. Tedix suggests a
   **Short name**, which you can change.
3. Enter the **Rules (JSON)**.
4. Choose **Create**.

If the page refuses the definition, the dialog keeps your text and shows the
reasons. Fix them and choose **Create** again.

## Review a version before you publish it

1. Choose **More actions** on the rule set, then **Show versions**.
2. Read the list. It shows the newest version first. Each version shows its
   change summary and when it was published.
3. An **In use by** badge names the tedi, or the number of tedis, that follow
   that version. A **Not active** badge marks a version that is no longer
   active.

The versions list does not show a side-by-side comparison. To see the rules
you would change, choose **Publish version**: the dialog opens with the
current version's text.

## Publish a new version

1. Choose **More actions** on an active rule set that your organization owns,
   then **Publish version**.
2. Edit the **Name**, **Description** or **Rules (JSON)** as needed.
3. Optionally enter **What changed**. Describe the change in a sentence so
   the next reviewer knows why it was made.
4. Optionally tick **Archive this rule set with the new version** to archive
   it when the new version is saved.
5. Choose **Publish** to save the new version.

Publishing saves the version but does not change any tedi. A tedi follows a
version only after you activate it, as described below.

If someone else published a version while you were editing, the page refuses
your publish. Close the dialog, open the rule set again and make your change
against the latest version.

## Choose a version for one tedi

This moves one tedi to a version. Other tedis keep the version they use.

1. Choose **More actions**, then **Show versions**.
2. Choose **Use for a tedi** on the version you want. It appears only on an
   active version of a rule set that is not for an app.
3. In the dialog, choose the tedi that should follow this version. A tedi that
   already uses this version is shown but cannot be chosen.
4. Choose **Use this version**.

When it finishes, the page says which tedi now uses the version. If the page
says Tedix could not confirm the change, the tedi may still have moved. Open
the versions again and check the **In use by** badge before you retry.

The page checks that the tedi still follows the version it followed when the
page loaded. If another admin changed it in the meantime, the change is
refused. Reload the page and try again.

See [Team](./team.md) to manage the tedis in your organization.

## How a rule set changes what agents may do

A tedi follows the version chosen for it. The rules in that version decide
what the tedi may do without a person's decision. For example:

- `governancePolicy.autonomy` sets whether low- and medium-risk work runs
  without an approval card. With `"maxRisk": "high"`, high-risk work also
  starts without one; critical actions still ask a person. A commit the tedi's
  cloud computer cannot push is then handed to a Mac runner, or published by
  Tedix where an operator has switched cloud publishing on.
- `governancePolicy.writeTier` can let a tedi make low-risk tool writes
  without asking, for the tool patterns the pack lists in `trustedTools`.
- `workItemConcurrency` sets how many delegated runs the tedi takes at once.
  It defaults to two and can be set up to eight.

A rule set cannot turn off the protections that always need a person. Permanent
deletion and critical actions still require a human decision, whatever the
rule set says. See [What an agent may do and who approves](./workers-and-governance.md) for the
full rules and [Approval settings](./approval-settings.md) to see which
actions ask first.

## Archive a rule set

1. Choose **More actions** on the rule set, then **Archive**.
2. Read the confirmation. If tedis still use it, the dialog names them
   and says that archiving stops those uses. Choose **Archive anyway** only if
   you have accepted that change.

An archived rule set stays in the list with the status **Archived**. It stops
being used, and its versions remain available for review.

## Before you change a rule set

- Check the **In use by** badge on the versions list, so you know which tedis
  follow each version.
- Write a clear **What changed** note. The note appears beside the version in
  the list.
- Choose a new version for one tedi first, then for the rest, if you want to
  check the effect on one tedi before the others move.
