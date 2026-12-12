---
sidebar:
  order: 10
title: "Give an AI assistant a task and find its result"
topic: "Learning paths"
resource_type: tutorial
description: "Give one existing Tedix AI assistant a task, find its result, and check the saved record."
summary: "A first useful tedi result with prerequisites, expected output, evidence, and recovery"
read_when:
  - Giving a Tedix AI assistant its first task
  - Checking whether a task reached a tedi
  - Recovering a first tedi run that did not finish
visibility: public
---

<a id="run-a-digital-worker-and-find-its-result"></a>

# Give an AI assistant a task and find its result

Ask a Tedix agent, called a **tedi**, to review a supplier using sample
numbers. You'll check both the recommendation and who produced it.
Choose [chat](#in-chat) or [the command line](#in-a-terminal) and send
the task once.

## Before you start

You need a Tedix Cloud organization with an active tedi and permission
to run tasks. A run can use [Tedix credits](../credits-and-billing.md).
This example needs no supplier files or access to email. To try a task
without Cloud, [use a folder on your Mac](../desktop-app.md#work-on-a-folder-on-this-mac).

<a id="give-the-worker-one-task"></a>

## Give the tedi one task

### In chat

[Connect your app](./first-plugin.md) and check that you have permission
to **Run tasks**. If you don't know a tedi's name, ask your app to list
available tedis in your organization first. Replace the names in brackets
and paste this request into the chat.

> Ask the Tedix agent [name] in [organization] to review this supplier.
> Show me the run ID and the agent's answer when it finishes.
>
> Here is the brief for the agent. Three orders arrived 4, 6 and 9 days
> late. Support replied within one business day twice and after four
> business days once. The unit price is €18 and our limit is €20.
> Give one recommendation, three facts that support it and two follow-up
> questions. Use only these facts. Do not use tools, create files or
> contact anyone.

If the chat shows a pending request, check that it names the right tedi
and matches your brief before approving it. If the answer is delayed,
ask for the status of the same run. Keep its ID so you can
[check who answered](#inspect-the-run). Skip the terminal steps.

### In a terminal

[Check your CLI connection](./first-connection.md#3-verify-the-saved-cli-profile).
If you chose **Read only**, [sign in again](./first-connection.md#2-sign-in-and-choose-the-organization)
and review **Run tasks** before sending this request.
Replace `acme` with your profile and `WORKER_SLUG` with the tedi's
short name or ID. For a Connect profile with several organizations, add
`--organization ORG_SLUG` after `-w acme` in every command on this page.
Use the same organization throughout.

```bash
tedix -w acme tedi WORKER_SLUG ask \
  "Three orders arrived 4, 6 and 9 days late. Support replied within one business day twice and after four business days once. The unit price is EUR 18 and our limit is EUR 20. Give one recommendation, three facts that support it and two follow-up questions. Use only these facts. Do not use tools, create files or contact anyone."
```

Keep the Home run ID printed by the CLI. Home records your request and
the named tedi's work under that ID.

## Check the answer

Look for one recommendation, three supporting facts and two questions.
Check the reasoning against the brief. For example, €18 is €2 under
budget, but all three orders were late. We have no evidence about product
quality. The agent should leave the questions for you to ask.

## Inspect the run

**In chat**, ask “Show the Tedix record for this run, including which
tedi answered, its final status and its reply. Do not start another run.”
Check the name and answer against the record. If the app cannot show
that record, you have not verified who answered.

**In a terminal**, replace `HOME_RUN_ID` with the ID you saved.

```bash
tedix -w acme inspect HOME_RUN_ID --events --artifacts
```

Look for the named tedi's own run inside the Home run. Check that it
finished and that it created no files. A queued request or an answer
from Home alone means you still need the tedi's result.

## If it does not work

### `Tedi not found`

Check the organization and the tedi's short name or ID. A display name
can differ from the short name the CLI expects.

### The CLI exits with code 3 or loses its connection

The task may still be running. [Read the existing run](../troubleshooting.md#the-cli-exits-with-code-3-or-loses-its-connection)
before deciding what to do. Sending the same request again can start a
second task.

### The run is waiting for approval

In chat, ask to see the pending action for the same run. In a terminal,
check the proposed action with these commands.

```bash
tedix -w acme status
tedix -w acme inspect HOME_RUN_ID
```

Only approve a review by the tedi you chose, with no tools, file changes
or outside contact. If you have permission to approve it, you can do so
in the terminal.

```bash
tedix -w acme approve HOME_RUN_ID "supplier-brief review only; no tools, files, or outside contact"
```

Reject a proposal that changes the agent, task or allowed actions.

```bash
tedix -w acme reject HOME_RUN_ID "does not match the supplier-brief review scope"
```

Inspect the run again after either decision to confirm its status.

### You need to stop an active run

To stop a run you no longer need, ask your app to cancel that run by ID
and check its final status. In a terminal, use the same Home run ID.

```bash
tedix -w acme cancel HOME_RUN_ID "first-worker run is no longer needed"
tedix -w acme inspect HOME_RUN_ID --events
```

Check that both the request and the tedi's work stopped. A cancellation
request alone does not confirm that the work ended.

### The run failed and offers recovery

Only use `retry` when the failed run offers **Recovery available** with
a Work Item ID. [Check the failed run and its retry options](../troubleshooting.md#resolve-approvals-and-failed-runs)
before trying again. Keep the original Home run ID.

### The run failed without offering recovery

Save the error and the run ID. [Check the cause](../troubleshooting.md#the-run-failed-without-offering-recovery-available)
before starting any new task.

### The run completed but the answer is incomplete or wrong

Explain what is missing and ask for a correction after the first run ends.
Keep both run IDs. A completed status records what the agent reported.
You still need to check the recommendation.

### The inspection does not name a tedi

[Check the original request and run ID](../troubleshooting.md#the-inspection-does-not-name-a-tedi).
If you cannot match the reply to the requested tedi, treat it as unverified.

### You still cannot recover the run

Choose [Get help](../support.md) in Tedix OS. Include the run ID, time,
status and error. People who can read your organization's Work can see
the request. Leave credentials and private project content out of it.
Keep organization and run identifiers out of public reports.
See [support terms](../self-hosted-boundary.md#support) for each setup.

## Next

- Learn [what a tedi owns and what Tedix records](../workers-and-governance.md).
- Learn when to use Home, tedis, or flows in [Skills, automations, flows, and
  runs](../skills-flows-workflows.md).
- Read the [agent guide](../agent-guide.md) before an external coding or
  research agent operates an organization.
