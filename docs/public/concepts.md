---
sidebar:
  order: 30
title: "Core concepts"
topic: "Platform"
resource_type: guide
description: "The small set of Tedix terms a new operator or agent needs before using the platform."
summary: "Public glossary for organizations, tedis, runs, Work Items, projects, work groups, goals, Documents, apps, skills, and approvals"
read_when:
  - Learning Tedix terminology
  - Translating a product request into Tedix objects
  - Distinguishing tedis, runs, tools, skills, and Work Items
visibility: public
---

# Core concepts

Tedix separates what an organization keeps (tedis, memory, permissions,
records) from the temporary compute and model calls used for one piece of
work. The compute is disposable; the identity, permissions, and record are not.

## Identity and ownership

| Term          | Meaning                                                                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization  | Tenant boundary that owns tedis, applications, connections, memory, policy, and evidence.                                                                              |
| Tedi          | AI assistant with a stable identity, role, memory, skills, policies, and runtime.                                                                                      |
| Workspace     | Organization-owned place in Tedix OS for related work, conversations, and shared workpieces.                                                                           |
| CLI workspace | Local connection profile for an authenticated organization gateway. Selecting it chooses where CLI commands run; it does not create or select a Workspace in Tedix OS. |

## Work and execution

Open Work to review one decision at a time in your installed Decisions app.
Finish the batch to see when the next cards arrive, or open Activity to read
recent activity and receipts. Your organization chooses the apps and batch
settings; [workspace apps](./build-a-workspace-app.md#decisions)
explains how to set them up.

| Term        | Meaning                                                                                                                                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Home        | The conversation where you ask for work. Tedix answers there or hands the request to a tedi, and saves each turn as a run.                                                                                                                                                                                                      |
| Run         | The saved record of one tedi turn or skill execution: status, events, rationale, artifacts, and result. A Work Attempt can point at several runs.                                                                                                                                                                               |
| Work Item   | One piece of work with a "done when", an owner, a priority, a risk level and the person or agent assigned to do it. States: proposed (in triage), accepted, completed, cancelled.                                                                                                                                               |
| Goal        | Why work exists, with a statement of what success looks like. Projects and work groups serve a goal; the API and tools call it an objective. See [How work is organized](./how-work-is-organized.md).                                                                                                                           |
| Project     | A standing area of work with no end date, or an engagement with an end date that is archived when it ends. Each has one owner, a brief and a goal.                                                                                                                                                                              |
| Work group  | Links Work Items around a deliverable, investigation, or incident. It can span projects and has its own owner, stage, target date, and proof. The API calls it a case.                                                                                                                                                          |
| Document    | A saved file in a Workspace: a document, sheet, presentation or video. Every save is an append-only revision; the Document points at its current one. Tools and the API call it an Output.                                                                                                                                      |
| Runner      | A process that picks up Work, keeps the Attempt lease active while the agent runs and records the result. The host agent starts and updates runners on this machine. See the [Work run glossary](./how-work-is-organized.md#work-run-glossary).                                                                                 |
| Task        | Handle for asynchronous work. Having a task id does not mean the work finished.                                                                                                                                                                                                                                                 |
| Request     | A question, a request for input, a handoff or a coordination note addressed to a person; the API calls it an interaction. The Decisions page shows open requests as cards. An answer given in Tedix OS reaches the session that asked; a tedi may answer in its own name, and a later human answer is recorded as a correction. |
| Delegation  | A lead session's hand-off of work to a subagent or another session, registered as an accepted Work Item and completed with a recorded outcome.                                                                                                                                                                                  |
| Workstation | Bounded Sandbox lease for jobs that need files, processes, a repository, or operating-system tools. It is additive compute, not the tedi's identity.                                                                                                                                                                            |

## Capabilities

| Term         | Meaning                                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP app      | Tenant-configured collection of tools, resources, prompts, or widgets exposed through the Model Context Protocol.                                                     |
| Connector    | The MCP connection a host such as Claude, Codex or ChatGPT uses to reach your organization's tools: `https://connect.mcp.tedix.dev/mcp`, with sign-in in the browser. |
| Tedix plugin | Packaged Tedix skills and the connector for Claude Code, Codex and the ChatGPT desktop app; Claude chat and Cowork add the connector directly.                        |
| Connection   | Organization- or user-scoped authorization linking an app to an external provider.                                                                                    |
| Tool         | Callable capability with a schema, scope requirements, and an execution handler.                                                                                      |
| Skill        | Reusable procedure a tedi can learn, run, evaluate, and improve; some skills run on a schedule as automations.                                                        |
| Code Mode    | Direct gateway lane where an agent discovers namespaced tools and composes bounded JavaScript calls without creating a Home run.                                      |

<a id="governance"></a>

## Who may do what

| Term               | Meaning                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Principal          | Anyone or anything that can act or approve: a person, a tedi, or an external agent.                                                          |
| Policy             | Rule that permits, denies, limits, or escalates an action.                                                                                   |
| Approval           | A decision by a person or another tedi, required before a protected action. Nobody approves their own request.                               |
| Rationale          | The recorded explanation for a decision or run. It explains; it does not show the result is right.                                           |
| Artifact           | Addressable output such as a report, file, or patch.                                                                                         |
| Settlement         | The result a tedi records when a run or Work Item finishes. It is the tedi's report, not a check.                                            |
| Attempt            | The saved record of one try at a Work Item. You can read it after the agent session ends.                                                    |
| Admission          | The check that a Work Item is ready and that this agent may start it, done before an Attempt begins.                                         |
| Lease              | The time-limited hold a running Attempt keeps by sending heartbeats. If the agent stops, the lease expires and the Attempt can be restarted. |
| Provider reference | The outside system's own id for an action it performed, such as a sent message id.                                                           |

The key distinction is continuity: a tedi and its organization's memory outlive
individual runs and runtime changes, while permissions stay limited per action.

### Work screen glossary

| Technical term | What you see in Tedix OS | Meaning                                                        |
| -------------- | ------------------------ | -------------------------------------------------------------- |
| Work Item      | Task                     | A piece of work with an owner and a result to check.           |
| Attempt        | Run                      | One recorded try at a task.                                    |
| Executor       | Who should do this task? | The person, agent, or tool chosen to do the task.              |
| Dispatcher     | Runner                   | The process that picks up tasks on a connected machine.        |
| Disposition    | Status                   | Whether a task is proposed, accepted, completed, or cancelled. |
| Evidence       | Supporting records       | Links, files, or reports people can review to check a result.  |

Continue with [What an agent may do and who approves](./workers-and-governance.md) or the
[Getting started](./getting-started.md) guide.
