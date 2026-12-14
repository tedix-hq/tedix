---
sidebar:
  order: 34
title: "Work groups"
topic: "Platform"
resource_type: guide
description: "Group existing Work Items around one result, track progress toward a target date, and record where to check what was delivered."
summary: "Create a work group in Tedix OS, link and remove Work Items, read the timeline, and save delivery evidence."
read_when:
  - Coordinating a deliverable, investigation or incident across Work Items
  - Checking progress against a work group's target date
  - Recording where to verify a group's result
visibility: public
---

# Work groups

Use a work group when several Work Items contribute to one result. For
example, a **Deliverable** group for a new sign-in flow could link the API
change, the OS update and the release check. The group has one owner, its own
stage and an optional target date.

Use a [project](./how-work-is-organized.md) for an ongoing area of work, such
as the API, or for an engagement with its own brief and goal, such as a
customer pilot. A work group can sit inside a project or link items across
projects. The linked items keep their own projects, and a Work Item can
belong to more than one group.

## Create a work group

1. In Tedix OS, open **Work**, select **Planned**, then choose **Work groups**.
2. Select **New work group**. Enter a **Name**, choose a **Kind** such as
   **Deliverable** or **Investigation**, and choose an **Owner**. You can
   also choose a **Project**.
3. Select **Create**, then open the group by name in the list.
4. To set a deadline, go to **Overview**, choose a **Target date** under
   **Delivery**, and select **Save**.

## Add or remove Work Items

Open the group's **Work Items** tab and select **Add a Work Item**. Choose
an existing item, or type at least two characters from its title to search
across projects. If the group has a project, the picker initially offers
items from that project. Optionally fill in **Why it belongs here**, then
select **Add Work Item**. The item appears in the tab with its status and
any reason you entered.

An organization owner or admin can open the item's **Actions** menu in
that tab, choose **Remove from work group**, then confirm with **Remove**.
This removes the link and leaves the Work Item and its history intact.

## Read progress and the timeline

Open **Overview** to see how many linked Work Items are finished. Cancelled
items are counted separately and excluded from the progress total. If the
group has a target date, the pace badge compares progress with the time
available from when the group opened. For example, **Behind** means fewer
items are finished than the elapsed time would suggest.

The **Work Item timeline** shows when linked items started and how their
work overlapped. Items appear on the timeline once they start. To see the
current status of an individual item or open its record, use the **Work
Items** tab.

## Record proof of delivery

1. In **Overview**, find **Delivery** and enter a link or reference in
   **Delivery evidence**. Use something a teammate can check, such as
   release notes for the shipped change or a report that records the result.
2. Select **Save**. Check **Delivery evidence** in the work group summary
   to make sure the reference was saved. A web link opens from the summary.
3. When the group is finished, choose **Closed** under **Stage**. Closing
   the group leaves each linked Work Item's status as it was.
