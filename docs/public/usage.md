---
title: "Read the Usage page"
topic: "Operate"
resource_type: guide
description: "See what your organization's agents used, what each week's credits paid for, and what runs cost, and set spending budgets."
summary: "Settings > Billing > Usage: each tab, the period and Cost or Tokens switches, per-agent views, and how the page relates to credits and caps"
read_when:
  - Seeing what last week's credits paid for, or which runs failed
  - Checking what agent runs cost this week or this month
  - Comparing models by cost, tokens or success rate
  - Finding which project or Work Item spent the most
  - Adding a budget for a project, work group or Work Item
visibility: public
---

# Read the Usage page

Open **Settings → Billing → Usage** or go to `/usage`. What you see depends
on your permissions. With billing access, you can review your organization's
runs, models, tokens and estimated costs in US dollars.

An agent here is an AI assistant that carries out tasks with tools, such as
Codex, Claude, OpenCode or one of your tedis. A run is one attempt by an
agent at one Work Item.

## Who can see it

Without billing access, you see **Overview**, including your own week under
[What credits paid for](#see-what-a-weeks-credits-paid-for). Under **Your credits** you can
check how many credits you used this month and when they renew. During a trial
you see when the trial ends instead, because trial credits do not renew. If
you have a monthly cap, you also see how many credits you have left. If
credits are unavailable for your account, the page says so. **What your AI runs
cost** lists your own recent runs with their estimated and charged credits.

With billing access, you see three tabs:

- **Overview** shows the credits your organization used and has left, and
  [what AI runs cost](./credits-and-billing.md#estimates-and-final-charges).
- **Details** shows what the runs cost, in the sections **Summary**,
  **Models**, **Projects**, **Results**, **Providers** and **Limits**.
- **Budgets** shows spending limits.

If you can manage billing, **Billing and invoices** also appears at the top
right.

## See what a week's credits paid for

Under **Overview**, **What credits paid for** shows one week at a time,
Monday to Sunday in UTC. It opens on last week; use **Previous week** and
**Next week** to move. With billing access you see the organization. Without
it you see only your own use. Accounts without Tedix credits do not have this
section.

It shows:

- The credits recorded in the week, split **by person**, **by tedi** and **by
  project**. Each split adds up to the week's total. Use that no person, tedi
  or project is recorded for has its own line.
- Beside each line, the tasks finished, files made and replies written by the
  runs those credits paid for. Open a finished task or a file from the lists
  below.
- The three most expensive runs, and every run that failed or was stopped,
  with their credits and a link where the run has a page. A chat that someone
  else sent links to its workspace, not to the chat.

Nothing is estimated, so read these limits:

- A project is known from a model call's Work Item. Tool runs, other services
  and chat replies outside a Work Item appear as **Not linked to a project**.
- Files are counted when they record the run that made them. A file made
  inside a chat reply is not linked to it yet.
- If a run's outcome cannot be read, the page says how many such runs there
  are. It does not count them as successful or failed.
- A model call can take about 15 minutes to appear.
- For weeks more than 90 days old, some runs may no longer name a person.

A week with nothing recorded says **No usage was recorded in this week**.

## Choose a period and a measure

In **Details**, choose the period: **24h**, **7d**, **30d** or **90d**. It
starts on **7d**. Every section except **Limits** uses the period you choose.
With **24h** the chart shows hours; otherwise it shows days. Times are in UTC.

On **Summary** and **Models**, choose **Cost** to see US dollar estimates or
**Tokens** to see measured tokens.

## Summary

The large number is the estimated cost for the period. Below it are the number
of finished runs, how many of them have no recorded cost, and the **Tedix
credits** your organization used, with their estimated value in US dollars.

The chart has one bar per day (or hour). Each colour is one agent, Tedix
credits, or Cloudflare. The strip under the chart shows each one's share, for
example "Codex 2%" or "Tedix credits 80.3%". Hover over a bar to see its
values.

**N% of runs unpriced** counts runs with no recorded cost, for example a run
whose agent did not report the model or its tokens, or one that used a model
on your own gateway that has no price. Tedix leaves these blank. Choose it to
list those runs, each with a link to its Work Item.

## Models

**Usage by model** has one row per model:

| Column        | What it shows                                          |
| ------------- | ------------------------------------------------------ |
| Runs          | Runs that used the model                               |
| Tokens        | Input and output tokens, or — when none were reported  |
| Cached %      | Share of input tokens served from the provider's cache |
| Cost          | Estimated cost of the priced runs                      |
| Cost per run  | Cost divided by the priced runs                        |
| Per 1M tokens | Cost for each million tokens                           |
| Unpriced runs | Share of runs with no recorded cost                    |

Choose a model name, or **View breakdown** in its row menu, to see the same
model split by agent: runs, cost, input, cached and output tokens, and
whether the cost is a **Metered estimate** (pay per use) or a **Subscription
estimate** (a share of a plan such as Claude Max).

## Projects

**Cost by project** has one row per project, plus **No project** for runs
outside a project. It shows runs, cost, unpriced runs and **Cost per
completed item**. Choose a project to open it.

## Results

**Success by model** shows, for each model, how many runs it made, its
**Success rate** (with the number that succeeded) and **Cost per success**.
Success counts Work runs that finished successfully; it does not prove the
result is correct.

**Over estimate** lists Work Items that cost more than their estimate, with
the amount used and the amount estimated. Admins also see **Routing
settings**, where they choose which models agents use.

## Providers

**Providers** shows billing reported by the providers themselves, when your
organization has it set up:

- **Amazon Bedrock**: calls, tokens and the estimated AWS cost.
- **Cloudflare billed usage**: the billed cost of each Cloudflare product,
  with a total, and how Workers AI usage compares with the Tedix credits
  charged for it. A day can show "Cloudflare billing pending" until
  Cloudflare reports it.

## Limits

**Limits** shows each plan your agents use, such as Codex, Claude Max or
Tedix credits. For each plan it shows the share of each allowance window
used, when the window resets, and a dotted marker for an even pace through
the window. **Shared account usage** lists plan use that recorded
runs do not explain.

## Where you can see billing figures

The credit indicator beside the chat box is specific to you. Depending
on your access, it can show your personal allowance or the share of
monthly credits used by the conversation. Sharing the conversation does
not share that indicator.

If you ask an agent how much of a plan limit is left, Tedix directs you
to **Usage**. It keeps billing figures out of the agent's reply, even
when you have billing access, because others may read that reply later.

The same applies to a coding agent you connect with your own account, such as
Codex or Claude Code: Tedix replies with a link to this page instead of the
figures.

You can also read the figures in your own terminal. Sign in with
`tedix login`, then run `tedix usage`. It needs billing access, and it replies
with a link to this page when a coding agent or a script runs it.

On a Work Item, people with billing access see what each run cost, what it was
expected to cost and how much plan allowance it used. Routing history and
success tables show costs to them too. Everyone else, and every agent, sees the
same records without those amounts, but with the model, tokens and run time.
Comments and notes never show an amount to anyone: they say `[see /usage]`
where one was quoted.

## Budgets

A budget is a spending limit for the whole organization, a project, a work
group or one Work Item. **Budgets** lists each budget, what it has spent and
what is left. Choose **Used up** to see only budgets that reached their
limit.

A budget in credits counts what the work really cost. Tool runs inside your
plan's [monthly allowance](./credits-and-billing.md#included-allowances-for-runs-and-storage)
count as 0.

Owners and admins can add or change a budget:

1. Choose **Add a budget**, or **Edit** next to an existing one.
2. In **Applies to**, choose **Organization**, **Project**, **Work group** or
   **Work Item**, then choose which one.
3. Enter the **Spending limit**, for example 25 US dollars.
4. Enter the **Amount set aside** in US dollars, or leave it at 0. It
   cannot be more than the limit.
5. In **At the limit**, choose **Keep going and tell owners** or **Stop work
   at the limit**.
6. Choose **Add budget** or **Save budget**.

When editing, turn **Budget is on** off to pause a budget without deleting
it.

## Filter by agent

The page has no agent filter. To compare agents:

- On **Summary**, read each agent's colour in the chart and its share in the
  strip below it.
- On **Models**, open a model's breakdown to see it split by agent.
- For one tedi's cost, owners can use **Cost by tedi** on **Billing →
  Overview**.

## How this page relates to credits and caps

Tedix bills in credits; 1 credit is €0.01. This page shows US dollar
**estimates** so you can compare agents and models, including runs on your
own plans and keys that use no Tedix credits. It is not an invoice.

- To see exact credit counts, owners open **Billing → Overview**. To buy
  credits, they open **Billing → Credit packs**.
- To change a cap for a tedi or member, open **Billing → Limits → Monthly credit caps**.
  If you cannot manage billing, ask an organization owner to change
  the cap. See [Credits, plans and usage](./credits-and-billing.md).
- A monthly cap limits the credits one tedi or member can use. A budget on
  this page limits spending for the organization, a project, a work group or
  a Work Item. Both can apply to the same run.
- To set a spend limit on your own model key or gateway, see
  [Providers](./providers.md).
