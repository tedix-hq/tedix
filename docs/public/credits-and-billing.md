---
title: "Credits, plans and usage"
description: "How Tedix credits work, what each plan includes, and how to see and limit your organization's usage."
summary: "1 credit = €0.01, what uses credits, what each plan costs and includes, credit packs, pay-as-you-go, and caps per tedi and member"
read_when:
  - Choosing a Tedix Cloud plan
  - Checking how many credits your organization has used this month
  - Your organization ran out of credits or got an 80% or 100% notice
  - Setting a monthly cap for a tedi or a member
visibility: public
---

# Credits, plans and usage

Tedix Cloud measures all usage in Tedix credits. You can see how many credits
your organization has used this month, buy more when you need them, and set
monthly caps so one tedi or one person cannot use them all. In **Settings**,
choose **Billing** to see **This month**. Only organization owners
can manage billing.

Tedix Cloud is an invited beta. See [Release status](./release-status.md) for
what is available today.

## What a credit is

1 credit = €0.01. A credit pack of 1,000 credits costs €10.

Credits are the only unit you see and the only thing you are limited by. Every
limit is monthly; there are no daily limits.

## What uses credits

Three kinds of work use credits from the same monthly balance:

| What      | How many credits                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AI        | Each reply or step a tedi or Home writes uses credits. Longer and more complex work uses more. The number is worked out for every call and rounded up to a whole credit. |
| Tool runs | Each run of a tool or code through the Tedix gateway past the monthly allowance draws credits at the plan's rate. Inside the allowance they cost nothing.                |
| Services  | Some tools charge a fixed number of credits each time they run, for example an SEO check. The tool tells you its price.                                                  |

Billing shows how many credits each of these used this month.

### Estimates and final charges

When an AI call ends, Tedix counts an estimate of its credits at once. The
final cost comes from the provider's record, usually within a few minutes.
Then the estimate becomes a charge, and your balance changes by the
difference. This can happen when nothing is running.

**Available to use now** already leaves out every estimate that is still
waiting.

To see which runs are behind a change, open **Settings → Billing → Usage**, or
**Billing → Overview**, and look at **What AI runs cost**. Each list shows the
newest runs first:

- **Estimated, waiting for the final cost**: the credits a run counts as now.
- **Charged in the last 48 hours**: the estimated and the charged credits, when
  the run happened and when it was charged. **No estimate recorded** means the
  call was charged before it reported an estimate.

Each line names the Work Item, tedi, chat reply or background work, and the
person it ran for when there is one. Organization owners see every run. Everyone
else sees only their own. Agents cannot read this list.

If the provider's record never gives a cost, Tedix drops the estimate after
about two days and does not charge it. Tedix never makes up a missing amount.

## Included allowances for runs and storage

Your plan also includes monthly allowances for three meters, sized by how many
agents your organization has. **Billing → Overview → Included allowances** shows
each meter's included amount, how much you have used, and any credits charged.
While a meter is inside its allowance it costs nothing; beyond it, usage draws
credits at these rates:

| Meter           | Included each month       | Rate past the allowance |
| --------------- | ------------------------- | ----------------------- |
| Tool runs       | 2,000 per agent           | 0.1 credit each         |
| Background work | 300 run starts per agent  | 1 credit each           |
| Storage         | 5 GB, plus 1 GB per agent | 50 credits per GB-month |

A tool run is each run of code or a tool an agent starts through the gateway,
including stored code tools. Runs within the allowance work with a zero credit
balance and use none of a Work Item's credit budget. Once you reach the
allowance, more runs require available credits or pay-as-you-go. Spending caps
and subscription rules still apply.
Background work covers run starts that happen on a schedule or automatically,
without someone asking. Storage is the files, outputs, memory and history kept
for your organization. Allowances renew with your billing month and do not
carry over.

## What each plan includes

The plans on sale include no AI credits. You pay for the plan, and AI use is
charged in credits on top. Each plan's card in **Billing → Plan** shows the
credits it includes before you choose it.

| Plan       | Organization fee | Each builder       | Each active agent           | Credits included each month |
| ---------- | ---------------- | ------------------ | --------------------------- | --------------------------- |
| Solo       | None             | 1 builder included | €15 a month, up to 3 agents | 0                           |
| Startup    | €49 a month      | €10 a month        | €15 a month                 | 0                           |
| Agency     | €199 a month     | €10 a month        | €15 a month                 | 0                           |
| Enterprise | €1,000 a month   | €10 a month        | €15 a month, €12 above 100  | 0                           |
| Group      | €5,000 a month   | €8 a month         | €12 a month                 | 0                           |

Group also costs €500 a month for each organization in the group. A builder
is a person who can create and change things: an owner, admin or member.
Approvers and viewers are free. An active agent is a tedi or connected agent
that ran at least once in the month. You can choose Solo, Startup or Agency
yourself; for Enterprise or Group, choose **Get help** in Tedix and say what
you need.

A new organization starts with a 14-day trial that includes 500 credits. Trial
credits are given once and do not renew. When a plan you choose starts, any
unused trial credits end.

When you choose a plan, Tedix asks how you want to pay for AI before the
payment page opens:

- **Charge AI use up to a monthly limit.** Enter the limit in euros; €50 is
  filled in. AI is charged as you use it, at €0.01 per credit, and never above
  the limit. [Pay-as-you-go](#pay-as-you-go-with-a-monthly-cap) turns on with
  this limit when the plan starts. A reply still needs enough room under
  that limit if you have no credits left.
- **Keep pay-as-you-go off.** Paying for a plan with no included AI credits
  does not restore a reply by itself. You need enough
  [credit pack credits](#buy-credit-packs), your
  [own API key](./providers.md#add-your-own-key) set up for chat, or to turn on
  pay-as-you-go later in **Billing → Limits**.

If you have a promotion code, choose **Add promotion code** on the payment page.
When the code covers the whole amount due, you do not need to enter a card. AI
use and later payments may still be charged, so add a payment method in the
billing portal before the code ends. Promotion codes do not apply to credit
packs.

If you cancel the payment, nothing changes. Tedix never turns pay-as-you-go on
without a limit you chose.

An organization on an earlier plan or a contract may still have included
credits. **Billing → Plan** shows how many. They renew at the start of each
billing month, and credits you did not use do not carry over.

## When a subscription ends

If you cancel a subscription so that it ends with the paid period, the plan
works until that date. **Billing → Plan** shows it as **Ends**. If the
subscription is cancelled at once, the plan ends at once.

After the plan ends:

- AI chat and tool runs stop, and you cannot add tedis, until you choose a
  plan. Your own API key does not change this.
- You can still sign in, open and edit files and tasks, read past chats and
  download invoices. This has no end date.
- No credits are included. Trial credits are given once, so subscribing and
  cancelling does not bring them back.
- Credits left in credit packs stay. You can use them again when you choose a
  plan, until each pack expires. You cannot buy packs without a plan.

To continue, choose a plan in **Billing → Plan**.

## Buy credit packs

Open **Billing → Credit packs**. Under **Buy credit packs**, find the pack
you want and choose **Buy** beside its price. Packs are one-time purchases:

| Pack           | Price |
| -------------- | ----- |
| 1,000 credits  | €10   |
| 5,000 credits  | €50   |
| 10,000 credits | €100  |
| 25,000 credits | €250  |
| 50,000 credits | €500  |

Pack credits last 12 months from the day you buy them. Tedix uses any credits
your plan includes first, then your pack credits, starting with the ones that
expire soonest.

## Notices at 80% and 100%

Tedix tells you once each month when your organization has used 80% of its
included credits, and again at 100%. The notice appears under **This month**
at the top of **Billing**.

If your plan includes no credits, you get one notice each month when you reach
80% of your [pay-as-you-go limit](#pay-as-you-go-with-a-monthly-cap). If one
charge takes you from below 80% to 100%, the notice says you reached the limit.
With pay-as-you-go off, you get no notice and
**Billing** shows **Add credits to use AI**.

## Credits set aside for replies in progress

Before each reply, Tedix sets aside enough credits for the longest answer it
could give. When the reply ends, you pay for what it used and the rest comes
back within moments. If a reply breaks off, its credits usually come back
within a few minutes, and after ten minutes at the latest.

While work is running, **Billing** shows how many credits are set aside.
**Available to use now** already leaves them out. If a new reply does
not fit in what is left, it says that credits are set aside. Wait a moment and
try again; you do not need to buy anything.

## Use your last credits

You can chat until almost all your credits are used. When fewer credits are
left than the longest answer could cost, Tedix sets aside what is left and
limits the length of the answer to that. A long answer can then stop early.

When credits may be too low for a reply, the message box and **Usage** say so
before you send. You can still send. Owners and
admins get the ways to continue; members see who can help, without the
organization's figures. Add credits and the notice goes away.

A reply starts only when the credits left cover your message and a short
answer. When they do not, chat says so under your message, which stays in the
chat so you can choose **Try again** later. Owners and admins get a link to each
way to continue. Members are told who can help. **Billing** shows **Too few
credits left to start a reply** with the same ways to continue. Chat suggests
starting over when the earlier messages are what makes the reply too
expensive. If the first reply in a new chat already needs more credits than
you have, starting another chat does not solve that shortfall.

## What happens when credits run out

When any included credits and pack credits are used up, new work that uses
credits stops. Work starts again when:

- an owner buys a credit pack,
- an owner turns on pay-as-you-go or raises its monthly cap, or
- the next billing month starts, if your plan includes monthly credits or
  pay-as-you-go is on. The message gives the date.

During a trial, buy a credit pack or use a supported AI provider of your own.
To use pay-as-you-go, choose a paid plan and turn it on with a monthly limit
that can cover your replies. Unused trial credits end when the paid plan starts.

If you have your own Claude or ChatGPT plan, connected in Tedix Desktop on your
computer, choose **Answer on my computer** under the stopped reply. Your message
goes to Claude Code or Codex there. It uses your own plan and no Tedix credits,
for that chat only. With both plans connected, you pick one: **Answer with
Claude Code** or **Answer with Codex**. The chat shows which one answered. To go
back, pick another model in **Chat settings**, where you can also choose either
plan before you send a message.

Before you choose it, know what such a reply needs and leaves out:

- Tedix must be open and online on that computer. If it is offline, the message
  waits up to 30 minutes; press Stop to take it back. If it goes offline while
  it answers, the reply ends and the chat says so; send the message again when
  the computer is back.
- Stop also ends Claude Code or Codex on that computer within a few seconds, so
  a stopped reply does not go on using your plan.
- It reads the chat, up to five pictures from it (PNG, JPEG or WebP, 8 MB
  together) and the documents you attached or picked from the workspace. Claude
  Code also reads scanned PDFs; Codex can't. The chat names any file it can't
  read, or reads only the start of. Nothing else from the workspace or your
  computer goes along, and Tedix saves no copy of the files on your computer.
- It can't use your connected apps or change anything in Tedix.

Codex needs a ChatGPT sign-in; it does not answer a chat when it is set up with
an API key. If you wrote your own standing instructions for Codex on that
computer, they apply to these replies too.

You see a plan only when your organization allows Claude or Codex under
**Settings → Providers** and has no spend limit on it.

You can also keep going without credits. In a chat, the stopped reply has the
link **Use your own AI**. It explains
[three ways](./providers.md#three-ways-to-use-your-own-ai): your own Claude or
ChatGPT plan, an API key for the whole organization, or a model on your own
computer.

## Switch Tedix credits off

An owner can switch off all AI that Tedix runs and bills to your credits. Open
**Settings → Providers** in Tedix OS and turn **Tedix credits** off. The page also
lists your sources in the order they are tried, and you can move them up or
down.
[Providers](./providers.md) explains everything else on that page: your own
keys and gateways, which models chat offers, spend limits and coding Work.

While Tedix credits are off:

- Chat answers through Claude Code signed in on the sender's own computer.
  That computer needs the Tedix runner running (`tedix host-agent`) and
  Claude Code installed and signed in with a Claude subscription. Tedix never
  uses an API key there.
- If that computer is offline, the chat shows **Waiting for your computer** and
  answers when the computer comes back online. If it stays offline for 30
  minutes, the message gets no answer, and Tedix does not answer it either.
- Every other AI call, such as a tedi run, Home and background features,
  uses your organization's own API keys or AI gateway. Where you have none,
  the call is refused with a message that says so.

Turn **Tedix credits** back on to go back to the usual behavior.

## Use your own AI gateway

An owner can connect the organization's own AI gateway, so chat models run
through it and it bills you instead of Tedix credits. Open **Settings >
Providers**, choose **Add provider**, then **Your gateway**. Two kinds work:

- **OpenAI-compatible URL**, such as OpenRouter, LiteLLM or Portkey: enter
  its address (for example `https://openrouter.ai/api/v1`) and its API key.
- **Cloudflare AI Gateway**: enter your account id, gateway id and a
  Cloudflare API token that may run AI Gateway. The gateway's stored keys or
  unified billing pay the model provider.

Tedix stores the key encrypted. When you save, Tedix lists the gateway's
models and sends one short test call. You pick which models chat offers; each
appears in the chat model picker. Chat calls go straight to your gateway with
your key, so they show in the gateway's own logs. Tedix adds no fee and no
credits move. A monthly spend limit on the gateway's card stops calls once
Tedix's estimate of their cost reaches it.

## Use your own Google Gemini key in chat

Tedix has no Google account, so Gemini models run only on your organization's
own Gemini API key. In **Settings → Providers**, choose **Add provider → Your
key**, pick **Google Gemini** and paste an API key from Google AI Studio.
Saving sends one short test call through Tedix's AI Gateway on the cheapest
Gemini model the key lists. When the test passes, that model joins your
organization's chat model list, and you can add more Gemini models by id on
the key's card, for example `gemini-3.8-flash`. Google bills these calls to
you; Tedix adds no fee and no credits move. Gemini models are available in
workspace chat; tedis and Home cannot use them yet.

## Add chat models to your own key

An organization's own Amazon Bedrock, Azure OpenAI, Anthropic, OpenAI,
Google Gemini or Workers AI key can also offer models that Tedix's chat model
list does not have. On the key's card in **Settings → Providers**, add the model by its id,
for example `us.amazon.nova-micro-v1:0` on a Bedrock key. It joins your
organization's chat model list, and its calls run on your key. Chat's own
model picker shows added Anthropic, OpenAI, Gemini and Bedrock models. A Bedrock model
answers in chat on your key's AWS account and region, and can also be chosen as
a tedi's model. Anthropic models on Bedrock are not available in chat yet. On a Bedrock,
Anthropic, OpenAI, Google Gemini or Azure OpenAI key, a model Tedix has no published price
for is estimated in the billing ledger from the public
[models.dev](https://models.dev) price list.

## Run coding Work on your own Bedrock key

OpenCode on a runner machine can do coding Work on your organization's own
Amazon Bedrock key. Use a route or a Work model pin that names the key and one
of its models, for example executor `opencode` with model
`key/aws-bedrock/us.amazon.nova-micro-v1:0`. The run shows `key/aws-bedrock`
as its provider, and its usage counts toward the key's monthly spend limit
together with the key's chat calls. It uses no Tedix credits.

For an Anthropic model on the key, such as
`key/aws-bedrock/anthropic.claude-sonnet-4-6`, OpenCode sends its model calls
to Tedix, which passes them to Bedrock with your key, as chat does. Tedix
checks the spend limit before every call and records each answered call in the
billing ledger, so runs on the same key, side by side or one after another,
stop at the limit. Only calls already in progress when the limit is reached
can go over it.

For other Bedrock models, Tedix gives the runner temporary AWS credentials made
from the key for that run only. They last up to four hours and are never
written to the machine; the key itself stays in Tedix. Tedix cannot check
these calls one by one, so a key with a monthly spend limit does not get them:
choose an Anthropic model or remove the limit. When the run ends, the Work
Attempt keeps its token totals. For accounts and regions with CloudWatch usage
metering enabled, the billing ledger counts that usage when the meter
processes it. Elsewhere, the Attempt records it at settlement at the published
Bedrock price (or the models.dev price). A key that is off, does not list the
model, or has reached its limit gets no credentials.

## Run coding Work on your own Anthropic, OpenAI, Gemini or Azure key

OpenCode on a runner machine can also do coding Work on your organization's own
Anthropic, OpenAI, Google Gemini or Azure OpenAI key. Turn on **Use for coding
Work** for the key on **Settings → Providers**, then use a route or a Work model
pin that names the key and one of its models, for example executor `opencode`
with model `key/google/gemini-3.8-flash`. On an Azure OpenAI key the model is
the name of a deployment on the key's resource. When the run is admitted, Tedix
gives the runner a key for that run only. OpenCode sends its model calls to
Tedix, which passes them to the vendor with your key; your key never leaves
Tedix. The run shows the key, for example `key/google`, as its provider. Each
answered call is recorded in the billing ledger at the models.dev price, with
no Tedix credits, and counts toward the key's monthly spend limit together with
the key's chat calls. Claude Code can run on an Anthropic key and Codex on an
OpenAI key the same way.

## Run coding Work on your own gateway

OpenCode on a runner machine can also do coding Work on one of your
organization's own gateways (Settings > Providers > Your gateway). Use a route
or a Work model pin that names the gateway and one of the models it lists, for
example executor `opencode` with model `gateway/acme/openai/gpt-6-mini`. When
the run is admitted, Tedix gives the runner a key for that run only. OpenCode
sends its model calls to Tedix, which passes them to your gateway with your
gateway's key; that key never leaves Tedix. The run's key lasts up to four
hours and works only for that model while the run is live, the gateway is on
and lists the model, and the gateway is under its monthly spend limit. The run
shows the gateway, for example `gateway/acme`, as its provider. Each answered
call is recorded in the billing ledger at the models.dev price of the model,
with no Tedix credits, and counts toward the gateway's monthly spend limit.

## Pay-as-you-go with a monthly cap

Pay-as-you-go is off unless you set a monthly limit when you
[choose a plan](#what-each-plan-includes) or turn it on later. When it is on, your tedis keep working after
your credits run out, and the extra credits cost €0.01 each.

To turn it on or change the cap later:

1. Open **Billing → Limits**.
2. Under **Pay-as-you-go**, turn on **Keep working past my credits**.
3. Enter a monthly cap in euros, for example €50. That allows up to 5,000
   extra credits a month.
4. Choose **Save**.

You are never charged more than the cap in a month. When the cap is reached,
new work stops until the next month, or until you raise the cap or buy a
credit pack.

Pay-as-you-go turns off when you move to a smaller plan or your subscription
ends. If you move back up, turn it on again to use it. If you subscribe again,
Tedix asks for a new limit.

## Caps for each tedi and member

If a reply stops at a cap, choose **Open monthly credit caps**. If you cannot
manage billing, ask an organization owner or admin to raise the cap.

In **Billing → Limits → Monthly credit caps**, choose **Tedis** or
**Members**, then search by name. **Credits used** shows how many credits each
tedi or member has used this month. Whoever is closest to their cap comes
first, marked **Near cap** from 80% and **At cap** once it is used up. To set a
cap:

1. Open the actions menu in the tedi's or member's row and choose **Edit cap**.
2. Enter the cap in credits, for example 2,000.
3. Choose **Save cap**.

Before each reply, Tedix sets credits aside for the longest reply it allows.
That amount must fit under the cap. Once the actual use is worked out, only that
counts and the rest is returned. So a very small cap, such as 1 credit, can stop
a short reply while **Credits used** still shows 0. If that happens, raise the
cap or leave the field empty.

When a tedi reaches its cap, that tedi pauses until next month; your other
tedis keep working. When a member reaches their cap, work they start pauses
until next month. Leave the field empty to remove the cap.

With **Members** selected, choose **Set default member cap** (or **Default cap**
if one is already set), enter the cap and choose **Save default**. It applies to every member who
has no cap of their own, so new members are covered without one entry per
person. A member's own cap replaces the default for that member.

When inference uses an organization's own provider key, its estimated cost
counts toward the same member cap before the request is sent. This estimate
counts for the rest of the billing period and does not use Tedix credits. A
member with a cap cannot use an organization-key model that Tedix cannot price.
**Credits used** still shows Tedix credit usage.

At 80% and 100% of a member's cap, the member and the organization's owners
and admins get an alert. When a member is capped, an owner can give them more
room for the rest of the month without changing the cap itself:

1. In **Billing → Limits → Monthly credit caps**, choose **Members** and find the member by name.
2. Choose **Top up** and enter the extra credits, for example 500.
3. Choose **Top up** to confirm.

The top-up applies right away and lasts until the billing month resets. The
member's row shows the total top-up beside their cap. The organization's audit
history records who made the change.

To reset one member's usage as an owner:

1. Open **Billing → Limits** and find **Monthly credit caps**.
2. Choose **Members** and search for the member by name. For a tedi, choose **Tedis** instead.
3. If **Credits used** is greater than zero, choose **Reset usage** in that row.
   Check the name in the dialog, then choose **Reset usage** again to confirm.

Their credits used this month go back to 0, so a tedi or member stopped by its
cap can work again right away. The reset adds no credits: your organization's
used and remaining credits stay the same. Each reset is recorded in the
audit history with who made it and how many credits it cleared. Agents
connected to Tedix can do the same with the `reset_credit_usage` tool.

### Limit resets

Tedix can give your organization limit resets, each with an expiry date. You
see them in **Billing → Limit resets**: **Available** shows how many you have
and when each one expires, and **History** lists each **Reset received**,
**Reset used** and **Reset expired** from the past 30 days. With none, it
says "No resets right now. Tedix gives them out: to ask for one, choose Get
help. A reset shows up here with its expiry date."

To use a reset as an owner or admin, for example when work stopped at the
monthly credit limit:

1. Open **Billing → Limit resets**.
2. Choose **Use reset**. A confirmation names the reset it will use and what
   it clears. Choose **Use reset** again to use it, or **Cancel** to keep it.

Tedix uses the oldest reset you have. It gives
back this month's included credits and sets every tedi's and member's usage to
0, so new work runs right away. Credit packs already used stay used, and
pay-as-you-go spend still counts toward its cap. A reset is never used on its
own, and an expired reset cannot be used. The audit history records who used
it and what was cleared. Agents connected to Tedix can use one with the
`use_usage_reset` tool, even while the organization is out of credits, and
list resets with `list_usage_resets`.

Tedix platform admins can give a reset to any organization, also one they do
not belong to:

1. Open **Billing → Limit resets** in your own organization and choose
   **Grant reset**.
2. Choose the organization by name. The dialog shows the resets it can still
   use, and nothing else about its billing.
3. Pick the last day the reset can be used and, if you like, a reason. The
   organization's admins see the reason.
4. Choose **Grant reset**. Clicking twice still gives one reset. To give
   another, open **Grant reset** again.

Agents with platform administration can call `platform.grant_usage_reset` with
`organizationId` and `expiresAt`, for organizations they belong to. A reset can
expire at most a year after it is granted. A platform admin signed in to Tedix OS is
recognized from their Tedix account, so **Grant reset** appears for them
without a separate sign-in.

A cap can only lower what one tedi or person may use. It never adds credits to
your organization, and it cannot be higher than your organization's credits
for the month. A member top-up only raises how far that member can go inside
your organization's credits; it does not add credits either. Only Tedix can
change the number of credits included in an Enterprise contract.

## Where else you see credits

- **Usage** in the account menu shows the percentage of this month's credits
  used, for example "23% used this month". This includes plan and credit-pack credits.
- In **Settings**, choose **Usage** in the **Billing** group to see what agent
  runs cost by model, project and provider, each plan's limits, and your budgets. See
  [Read the Usage page](./usage.md).
- On that page, **What credits paid for** shows a week's credits next to the
  tasks, files and replies they led to. See
  [what a week's credits paid for](./usage.md#see-what-a-weeks-credits-paid-for).
- Home shows what share of this month's credits each conversation used once
  its work is finished. You see it if you can view billing.
