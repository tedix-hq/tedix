---
sidebar:
  order: 41
title: "Review the audit log"
topic: "Working with agents"
resource_type: guide
description: "Use the Activity log in Tedix OS to see who or which agent did what, find an approval, filter the events and export them for a review."
summary: "A guide for organization members reading, filtering and exporting the audit log"
read_when:
  - Checking who changed something, or which agent did it
  - Finding when an approval was requested or granted
  - Preparing a file of recorded events for a review
visibility: public
---

# Review the audit log

The audit log is the organization's record of what happened and who did it.
In Tedix OS it appears as **Activity log** at `/audit`. To start, open
**Settings** and choose **Activity log** under **History**. Use it to answer
questions such as "who deleted this file?", "which agent ran this
skill?" and "when was this approval requested?".

Reading and exporting need the organization's activity-read permission,
which the viewer, member, admin and owner roles all include. You cannot edit
or delete events from this page.

## Open the log

1. Open **Settings**.
2. Under **History**, choose **Activity log**.

You can also follow the **activity log** link at the bottom of **Work →
Updates**.

The page shows a count of events, newest first, with a **Refresh** button and
an **Export** menu above them.

## What each event records

On a wide screen the events are a table with these columns. On a narrow
screen each event is a short card with the same information.

| Column       | What it tells you                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **Actor**    | Who or what acted: a name, a type badge and the start of its ID.                                                        |
| **Action**   | What was done, such as "File deleted" or "Approval requested".                                                          |
| **Resource** | The kind of thing it was done to and its name, such as "File · Harbour plan". Without a recorded name, it shows the ID. |
| **Source**   | The network address the request came from, or a dash when none was recorded.                                            |
| **When**     | How long ago it happened. Hover over it to see the exact time. In the cards, the address appears after the time.        |

The type badge in **Actor** tells people and agents apart:

- **Person**: a signed-in member of your organization.
- **Tedi**: one of your organization's tedis, the agents you manage on the
  [Team page](./team.md). The row shows the tedi's name.
- **Coding assistant**: an outside agent such as Codex or Claude working
  through a connection.
- **Tedix**, **Service**, **API key**: Tedix itself, an automated service or
  an API key.

A tedi's actions are recorded under the tedi, not under the person who asked
for the work. Open the event's details to see who or what was involved.

### Open an event's details

Choose **Details** on a row. The **Audit event** window shows the exact
action name, resource type and ID, the actor's type and ID, the source
address, the browser or app used, the event ID, and the organization ID. IDs have a
copy button.

**Metadata** at the bottom shows extra facts recorded with the event. For
actions by an agent it can include the agent's session, the Work Item it
belonged to and the risk level. If nothing more was recorded, it says so.

### Find an approval

Approvals appear as events with the resource type `approval` or
`approval_request`:

- **Approval requested** shows which tedi asked, and the event's metadata
  describes the request.
- **Approval approved** shows who or what approved it.

The resource ID is the approval's ID, so you can match a request to its
answer. To see only these events, set **Action** to `approval.requested` or
`approval.approved`. See [What an agent may do and who
approves](./workers-and-governance.md) for how approvals work. To answer a pending
approval, use [Needs you](./needs-you.md).

## Filter the events

Above the table is a filter row. Each filter matches exactly, so type or
choose the full value. Choose **Apply** to use the filters. They are saved in
the page address, so you can share or bookmark a filtered view.

| Filter            | What to enter                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Action**        | The exact action name, such as `approval.requested`. The field suggests common settings actions. Hover over an action in the table to see its exact name. |
| **Resource type** | The exact type, such as `organization`, `workspace` or `approval`.                                                                                        |
| **Actor**         | An actor ID. The field suggests people, tedis and agents from the events already loaded, by name. You can paste any actor ID.                             |
| **From**, **To**  | A first and last day. Both days are included, using your local time. **To** must be the same day as **From** or later.                                    |

Above the filters, the tabs next to **Events** narrow the log to one resource
type. They offer **All** and the most common types in the newest events. For
a type that is not listed, use the **Resource type** filter.

The heading shows how many events match. **Clear** removes every filter. If
nothing matches, the page says **No audit events match this filter**.

The page shows 20 events at a time. Use **Previous** and **Next** at the
bottom to move between pages.

On a narrow screen, the filters sit behind a **Filters** heading that
summarizes what is active. Open it to change them.

## Export events for a review

1. Filter the log to the events you want to review. For example, set **From**
   and **To** to the review period.
2. Choose **Export**.
3. Choose **Spreadsheet (.csv)** or **JSON Lines (.jsonl)**.

Your browser downloads a file named `audit-events-` followed by the date and
time. The file holds every event that matches your filters, not only the page
you are looking at. Without filters it holds all events.

- **Spreadsheet (.csv)** opens in a spreadsheet app. It has one row per event
  with the time, event ID, actor type and ID, action, resource type and
  resource ID. When events record them, extra columns follow for the agent
  session, the Work Item, the risk level, the approval rules that applied and
  a trace ID that support can use. The last column holds all the extra facts
  recorded with the event.
- **JSON Lines (.jsonl)** has one complete event per line. Use it when a
  script or another tool will read the file.

An export holds up to 5,000 of the newest matching events. If more match,
the file name ends with `-truncated-` and the number of events it holds, and
a message under the buttons says **Exported the newest 5,000 events; narrow
the filters to export the rest.** In a JSON Lines file, the last line also
says it was cut short. Narrow the date range and export again for each
period. If an export fails, the page shows the reason in red.

### From the command line

The `tedix audit` commands read the same log from a terminal or a script.
Your Tedix connection needs permission to read the organization's activity
(the `mcp:observe.read` scope). Change records also need you to be an owner
or admin of the organization.

| Command                   | What it does                                                                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tedix audit search`      | Shows one page of events, newest first. `--limit` takes 1 to 100. When more events match, the page ends with a cursor; pass it as `--cursor` for the next page.                                     |
| `tedix audit export`      | Saves matching events, newest first. `--format` is `csv` (the default) or `jsonl`. `--limit` takes 1 to 10,000 and defaults to 5,000. `-o` names a file; without it the events print to the screen. |
| `tedix audit changes`     | Lists change records: tool calls that agents made through Tedix, allowed or refused, oldest first. It covers the last 30 days unless you set `--since` and `--until`.                               |
| `tedix audit change <id>` | Shows one change record, looked up in the same 30-day range unless you set `--since` and `--until`.                                                                                                 |
| `tedix audit activity`    | Gives a readable review of recent agent activity: who acted, on whose behalf, which tools ran and what was refused. It covers the last 24 hours unless you set `--since`.                           |

`search` and `export` take these filters:

- `--actor <id>`, `--action <name>`, `--resource-type <type>` and
  `--resource-id <id>`, which match exactly like the filters on the page.
- `--since` and `--until`, each a day (`YYYY-MM-DD`) or an exact ISO time.
  In every `tedix audit` command, unlike the page, a day means midnight UTC
  at the start of that day, so `--until 2026-11-30` stops when November 30
  begins. To include a whole last day, set `--until` to its last moment,
  such as `2026-11-30T23:59:59.999Z`.

`changes` also takes `--resource <r>`, `--actor <id>`, `--subject <work item
id>`, `--limit` from 1 to 200 and `--cursor <n>`, the number the previous
page printed. `activity` takes `--since` as `24h`, `7d`, a day or an ISO
time, plus `--until`, `--actor <id>` and `--limit` from 1 to 500. Add
`--json` to `search`, `changes`, `change` or `activity` for output a script
can read.

For example:

```sh
# Approvals requested in November (UTC), one page at a time
tedix audit search --action approval.requested --since 2026-11-01 --until 2026-11-30T23:59:59.999Z

# A spreadsheet of the review period
tedix audit export --since 2026-11-01 --until 2026-11-30T23:59:59.999Z --format csv -o audit-november.csv

# Tool calls about one Work Item
tedix audit changes --subject <work item id>

# One change record in full
tedix audit change <change record id> --json

# What agents did in the last 7 days
tedix audit activity --since 7d
```

If an export stops at `--limit` while more events match, it says so and
suggests narrowing the filters, as the page does.

## Limits to keep in mind

- The log records actions Tedix saw. It does not prove that an action's result
  was correct.
- If the page cannot find a person's or coding assistant's name, it shows
  **Name unavailable**. The ID in the details still identifies the actor.
