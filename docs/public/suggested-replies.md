---
sidebar:
  order: 33
title: "Review suggested replies"
topic: "Platform"
resource_type: guide
description: "Review, edit or replace a reply a tedi drafted for a Needs you question, and control whether new replies are drafted or sent automatically."
summary: "How suggested replies work for questions from coding sessions"
read_when:
  - A tedi wrote a recommended answer for a question
  - Checking or correcting an automatic reply
  - Turning off suggested replies
visibility: public
---

# Review suggested replies

A suggested reply is an answer a tedi drafts for you when a coding agent
asks a question. For example, a tedi might suggest asking the agent to run
the focused checks before continuing. The reply goes back to the agent that
asked.

Tedix can draft a reply when [decision capture](./sessions-per-project.md)
is on for your Claude Code or Codex session, your reply policy has drafting
enabled with a tedi, and the question is still open and can wait. Urgent
questions and requests for you to sign in or give consent need your attention.
If there is no draft, you can still answer the question yourself.

## Review and send an answer

1. Open **Work → Needs you**. In **Show**, choose **Questions**, leave
   **Assigned to me** selected, and open the question.
2. Read the question and the text under **Recommended answer from**. Open
   **Why am I seeing this?** for the tedi's reasoning if it provided any.
3. The draft is filled in under **Your answer**. Keep it as written, edit it,
   or replace it with your own reply if you disagree with the suggestion.
4. Choose **Answer** to send the text in the box. The button label can vary
   with the question. If the request itself is unnecessary, use **Decline**
   where offered. That sends a negative answer to the request; to reject only
   the wording of the draft, replace the text instead.

## When Tedix sends a reply automatically

Automatic sending must be enabled in your reply policy. It is only available
for non-urgent questions from a session that can receive the answer. The
proposed next step must be reversible, pass the delivery checks, and be
within the session's limit on consecutive automatic replies. A reply you send
resets that count. If a draft does not qualify for automatic sending, it is
left for review.

**Sent automatically by** identifies a reply the tedi chose to send to the
asking session in its own name. Once the session receives it, the question
can leave the open list. To correct it, choose **All** in **Questions**,
open the request, write your correction, and choose **Override**. A correction
goes back to the agent and does not undo any action it already took.

## Turn drafting off

To keep capturing questions without getting drafts, turn off drafting in your
agent-turn policy. In your connected Tedix agent, ask it to read your policy
with `get_agent_turn_triage_policy` and save it with `drafting.enabled` set
to `false` using `update_agent_turn_triage_policy`. To keep drafts for manual
review and stop automatic replies only, turn off `autoSend.enabled` instead.

To stop capturing questions from your coding sessions on this machine, run
`tedix setup agents context disable-decision-capture` for the selected
organization. Earlier questions and replies remain in your history.
