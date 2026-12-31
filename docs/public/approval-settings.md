---
sidebar:
  order: 41
title: "Approval settings"
topic: "Platform"
resource_type: guide
description: "Choose which actions can run without asking, renew a saved approval and review past decisions in Tedix OS."
summary: "Organization defaults, action type opt-ins, saved approvals and decision history"
read_when:
  - Finding out why an agent did or did not ask for approval
  - Allowing a recurring action or reviewing a past decision
visibility: public
---

# Approval settings

Open **Work → Needs you**, set **Show** to **Approvals**, then choose
**Automatic rules**. Members can see the rules. Owners and admins with
approval rights can change them for the organization.

## What asks by default?

An agent can usually read information it already has access to. Everyday
changes inside the organization, such as updating a Work Item, can also run
without a card. Under **Runs without asking**, check which groups are on.
Turn a group off to ask again, or enter one Tedix tool name and choose
**Always ask** to make an exception for just that tool.

Other changes generally ask unless a rule covers them. Sensitive actions
such as paying money, sending external messages, publishing, deleting data
or changing access still need a person. Approval never gives an agent access
it lacks.

## Allow an action type across the organization

1. Open the app's **Tools** tab and find the declared action type on the
   tool's row, for example `comment_on_issue`. This setting covers eligible
   tools that declare that type. It does not cover a tool with no type, or
   a different action such as closing the issue.
2. Ask a signed-in organization owner or admin to enable that type through
   the Tedix API. For the issue-comment example, call
   `mcpGovernance.setActionTypeOptIn` with
   `{ "actionType": "comment_on_issue", "enabled": true }`.
3. Return to **Automatic rules → Saved approvals** to see the opt-in.
   To withdraw it, an owner or admin can switch it off there or make the
   same API call with `"enabled": false`.

## Save an approval with an end date

On an eligible decision card, choose **Approve** for this request alone.
To allow the same tool action across the organization, choose **Always allow
this**. Review what the rule covers, choose **1 day**, **7 days**, **30 days**
(the default) or **No end**, then confirm.

In **Automatic rules → Saved approvals**, each saved rule shows when it expires
and when it was last used. Once its end date passes, it stops approving
matching requests; they go back to a person. To use an expired rule again,
choose a duration and select **Renew**. A rule with **No end** stays in
effect until turned off. You can also turn a rule off early; deleting a
disabled rule keeps the record of past approvals.

## Review what was approved

Under **Work → Needs you → Approvals**, choose **History**. Each decision says
who approved, rejected or withdrew it, or which saved rule approved it, and
when. To find an older one, type a recipient, a word from the subject or an app
name in the search box, or choose **Older**. An automatic
approval for an action type names the organization setting that allowed it.
For an individual request, expand **Past decisions and what ran**, choose
**Approved** and find the request. Open **Observed execution** to see whether
Tedix recorded what the agent did after approval. The decision alone
does not show that the action succeeded.
