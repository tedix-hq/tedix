---
sidebar:
  order: 43
title: "Manage organization settings and members"
topic: "Working with agents"
resource_type: guide
description: "As an organization owner or admin, rename your organization, invite people and change their roles, and set the colors and fonts everyone sees in Tedix OS."
summary: "A guide for organization owners and admins using Organization profile and Team → Members"
read_when:
  - Renaming your organization or changing its address, logo or contact details
  - Inviting people, changing a member's role or removing a member
  - Setting your organization's colors and fonts in Tedix OS
  - Checking what an owner can change that an admin cannot
  - Listing members, roles, role templates or rules with the Tedix CLI
visibility: public
---

# Manage organization settings and members

Organization owners and admins manage the organization's profile and its
people in two places in Tedix OS:

- **Organization profile** (`/admin/organization`) holds the name, address,
  logo, appearance, plan and sign-in settings. Open **Settings** and choose
  **Organization profile**.
- **Team → Members** lists the people in the organization and their roles.

Members and viewers who open **Organization profile** see
**Only organization owners and admins can open these settings**. Ask an
owner or admin if you need a change there.

## Rename your organization

1. Open **Organization profile**. The **Profile** section is first.
2. Change **Organization name**. This is the name people see across Tedix.
3. Change **Slug** only if you also want a new web address. The slug is the
   short name in your organization's `*.os.tedix.dev` address, such as
   `acme-inc`. It may use lowercase letters, numbers and hyphens. Changing it
   moves your organization to the new address, so share the new link with
   your team.
4. Optionally update **Description** (up to 500 characters), **Website** and
   **Contact email**.
5. Choose **Save changes**. **Saved** appears next to the button when the
   change is stored. If **The profile was not saved** appears, read the
   reason below it and try again.

To change the **Logo**, select the logo image and choose a PNG, JPEG, WebP,
SVG or GIF file under 5 MB. The logo saves as soon as it uploads.

Open **Work delay alerts** to choose when Tedix warns you that a task is
waiting for an agent. Keep the defaults unless your team runs
its own agents on computers and needs a different warning time.

## Manage members and roles

Open **Team** and select **Members**. The list shows each person's
**Status** (**Active**, **Invited** or **Deactivated**), **Role** and recent
**Activity**. Use **All roles** and **All statuses** to filter the list.

Every person has one of four roles. Open **Team → Roles** to see exactly
what each role allows.

| Role       | What it is for                                                       |
| ---------- | -------------------------------------------------------------------- |
| **Owner**  | Full control of the organization, including billing and membership.  |
| **Admin**  | Runs organization operations, including members, without billing.    |
| **Member** | Does daily work in Tedix OS and with apps, without admin access.     |
| **Viewer** | Can read organization activity and analytics but cannot change them. |

### Invite people

1. In **Team → Members**, choose **Invite member**.
2. Under **Email addresses**, enter up to 20 addresses. Press Enter, a comma
   or a semicolon after each one.
3. Choose a **Role**: **Admin**, **Member** or **Viewer**.
4. Choose **Send invitation**. Each person appears as **Invited** until
   they accept. If an address could not be invited, Tedix shows
   **Invitation not confirmed for** that address with the reason.

If the email does not arrive, copy the link shown after you send one
invitation and pass it on yourself. It only works for the invited address. To
send the email again, open the **⋯** menu on that person's row and choose
**Send invitation again**.

The email names your organization, the sender and the person's role. Its link
works once and for 7 days. The invitation itself stays open until the person
joins or you withdraw it: after the link has expired, the same page asks them
to sign in with the invited address. A withdrawn invitation, or a sign-in with
another address, shows what went wrong and what to do.

Personal organizations cannot invite other people.

### Change a role or remove someone

- To change a role, pick a new role in that person's **Role** menu. A
  message such as "sam@example.com is now Admin" confirms the change.
- To see what someone can do, open the **⋯** menu on their row and choose
  **View access**. The dialog lists every permission their role grants. An
  owner or admin can also tick **Additional permissions** and choose
  **Save permissions**. Additional permissions can never go beyond what an
  owner has.
- To remove someone, open the **⋯** menu, choose **Remove member** and
  confirm. They lose access right away. You can invite them again later.

You cannot change your own role or remove yourself, and nobody can change or
remove an owner from this list. To add another owner, contact
[Tedix support](./support.md). An organization always keeps at least one
owner.

### Check members, roles and rules from the command line

The [Tedix CLI](./cli.md) can read the same member and role information, and
your organization's rules, from a terminal. Add `--json` to any command for
machine-readable output.

`tedix members` is read-only and needs organization admin access
(`mcp:settings`). A login without it is refused.

```bash
tedix members list --limit 50   # each member's ID, role, status and email
tedix members get <member-id>   # one member in full
tedix members roles             # the assignable roles and what each allows
tedix members scopes            # MCP scopes and which are admin-only
tedix members permissions       # permissions an admin can add to a member
```

`tedix roles` works with role templates. A role template sets a tedi's
persona, tags and standing objectives. It does not give the tedi any
permissions.

```bash
tedix roles list                     # your organization's and platform templates
tedix roles copy <template>          # copy a platform template into your organization
tedix roles apply <template> <tedi-id>
```

`copy` needs an owner or admin. `apply` needs delegation governance access,
and a person may have to approve it: the command then prints the approval
link. Both ask you to confirm first; `--yes` skips the question.

`tedix rules` reads the team rules and your own personal rules that agents
get at the start of each session. It needs `mcp:memory`.

```bash
tedix rules list --limit 20   # each rule's state, origin, scope and revision
tedix rules get <rule-id>     # one rule with its reason, source and earlier revisions
```

Approving, adding or retiring a rule happens in Tedix OS, in
[Brain → Rules](./brain.md).

## Set your organization's appearance

The **Appearance** section sets the colors and fonts everyone in the
organization sees by default. Each person can still choose light, dark or
system mode and keep their own accessibility settings.

1. In **Organization profile**, select **Appearance**.
2. Under **Light theme** and **Dark theme**, set **Accent**, **Background**
   and **Foreground**. Pick a color or type its hex value, such as `#2f6fed`.
   Use **Contrast** to make text stand out more or less.
3. Choose a **UI font** and a **Code font**.
4. Check the two **Live preview** panels. If the colors are hard to read,
   Tedix explains the problem and keeps **Publish appearance** off until you
   fix it.
5. Choose **Publish appearance**. **Published** appears when everyone's view
   has the new look.

To return to the Tedix look, choose **Reset**. This publishes the default
right away.

## What owners and admins can change

| Setting                                                           | Owner | Admin |
| ----------------------------------------------------------------- | ----- | ----- |
| Profile: name, slug, logo, description, website, contact email    | Yes   | Yes   |
| Appearance                                                        | Yes   | Yes   |
| See the plan's features                                           | Yes   | Yes   |
| **Change plan in Billing**                                        | Yes   | No    |
| Invite people, change roles, remove members                       | Yes   | Yes   |
| Change or remove an owner                                         | No    | No    |
| **Fetch approvals**                                               | Yes   | Yes   |
| **Agent request approvals**                                       | Yes   | No    |
| **Delegated approvals**, **Work proposals**, **Project sections** | Yes   | No    |
| **Danger**: retire the organization                               | Yes   | No    |

**Fetch approvals** decides what happens after an agent reads sensitive data.
Tedix then blocks its requests to public websites. Turn on **Allow fetch
approvals** to let an owner or admin approve one exact web address at a time.
Only a person can change this in Tedix OS; an agent cannot.

Admins do not see the owner-only sections in the list on the left of
**Organization profile**.

## Retire the organization

Only an owner can do this, and it affects everyone. In **Danger**, choose
**Retire organization**. Tedix asks you to verify your identity again, then
asks you to type the organization's name. Retiring the organization:

- disables all apps,
- removes access for every member,
- retires all tedis but keeps their memory, and
- cancels active subscriptions.

## Related guides

- [Manage tedis on the Team page](./team.md)
- [Inspect and archive workspaces](./workspace-administration.md)
- [Check credits, plans and usage](./credits-and-billing.md)
- [Review who did what in the audit log](./audit-log.md)
