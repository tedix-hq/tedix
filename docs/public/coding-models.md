---
title: "Coding models: choose the models coding agents may use"
description: "Use the Coding models app in Settings > Providers to see which models coding agents can use, add or remove a model, and control how provider keys reach a coding run."
summary: "The Coding models app: what it shows, adding and removing a model for coding runners, how provider keys are used in a coding run, and what an administrator must allow"
read_when:
  - Deciding which models coding agents may use
  - Adding or hiding a model for coding Work
  - Wondering how a coding run gets your provider key
  - Finding out why a coding run cannot use a model
  - Checking what an organization owner or admin must allow
visibility: public
---

# Coding models: choose the models coding agents may use

Coding Work runs on a runner machine: a computer where an agent (an AI
assistant that carries out tasks using tools) works on a Work Item. The
**Coding models** app is where your organization decides which models those
agents may use, and which of your provider keys they may borrow.

It is the same page as **Settings → Providers**, and chat uses the same list.
This guide covers the parts that matter for coding. For vendors, gateways,
spend limits and billing, see [Providers](./providers.md).

## What the app shows

Open **Settings → Providers** in Tedix OS. The **Providers** tab lists every
provider in the order Tedix tries them. Above the list:

- **Tedix credits** and **Fall back to Tedix included**: whether Tedix may run
  AI for you and bill your credits, and whether a failing own key may move to
  Tedix.
- **Background model**: the model for small jobs such as chat titles. It does
  not choose the model for a coding run.

Each provider row shows its kind, its status (**Working**, **Error**, **Not
ready**, **Off**, **Spend limit reached** and so on), a switch to turn it on or
off, and for your own keys and gateways, this month's spend. Click a row to open
its details, which have three tabs:

- **Overview**: who pays, what the provider is used for, the key (only its last
  characters), the region or address, the last call and error, this month's
  spend against the limit, and the **Coding Work** setting. For a subscription
  or a model on your own machines, it lists the machines that report it and
  whether each is signed in.
- **Models**: every model the provider offers and which ones are on.
- **Usage**: spend by day and by model.

The **History** tab lists every saved change: who made it, when, and what
changed.

A model shows a **No tool calls** warning when models.dev says it cannot call
tools. Coding agents need tools, so turn those models off. **Retired?** means
models.dev no longer lists the model, so calls may fail. A model with a short
"good at" line shows **Recommended**; Clef, which picks a model for each coding
task, reads that line.

## Add a model for coding runners

A coding agent can only use a model that its provider lists, that is not
hidden, and whose provider is on. There are two steps: have a provider, then
turn on its model.

### 1. Add a provider that can run coding Work

Choose **Add provider** and pick one:

| Choice                   | Use it for                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| **Your key**             | An Amazon Bedrock, Anthropic, OpenAI, Azure OpenAI, Google Gemini or Cloudflare Workers AI key |
| **Your gateway**         | Cloudflare AI Gateway, OpenRouter, LiteLLM or Portkey                                          |
| **Subscription**         | A Codex, Claude, Devin or Antigravity plan signed in on a runner machine                       |
| **Local**                | OpenCode with a model server on your own machines                                              |
| **Import from OpenCode** | Gateways and models from an existing `opencode.json`                                           |

The fields for each key and gateway are in
[Add your own key](./providers.md#add-your-own-key) and
[Add your own gateway](./providers.md#add-your-own-gateway). When you save a
key, Tedix stores it encrypted and makes one short test call. If the call
passes, the provider is on and the model that answered is added. If it fails,
Tedix shows the vendor's reason: a key is not saved, and a gateway is saved but
off.

For **Subscription** and **Local**, pick the plan or model source, give it a
name and choose **Add provider**. Someone then signs in on the runner machine;
Tedix never holds the login. The **Overview** tab shows which machines are ready
and the command to sign in on one that is not.

### 2. Turn on the model

1. Click the provider's row and open the **Models** tab.
2. Find the model. Use the search box, or choose **Show more** to see further
   models.
3. Turn on its switch. To change several at once, select them and choose **Turn
   on**.
4. If the model is not in the list, type its id in **Add a model by id** and
   choose **Add model**, for example `us.amazon.nova-micro-v1:0` on a Bedrock
   key.
5. On a key or gateway that can list its models, **Refresh models** adds new
   ones. They start hidden, so nothing new reaches a coding run until you turn
   it on.

A change takes effect as soon as it is saved. The page confirms with a new
revision in **History**.

## Remove a model for coding runners

- **Stop using a model but keep it listed**: open the provider's **Models** tab,
  select the model and choose **Turn off**. Coding agents no longer pick it.
  You can turn it on again later.
- **Stop using a whole provider**: turn off its switch. Chat and coding skip it.
- **Remove a provider**: open its **⋯** menu and choose **Remove…**. Tedix first
  checks what still uses it, such as chat models, Work routes or machines, and
  asks you to confirm each use. **Remove provider and key** also deletes the
  stored key. Providers that Tedix lists for every organization cannot be
  removed; turn them off instead.

Before it removes a provider, Tedix lists the Work that names it. Change those
routes or model pins first, or confirm that you accept the change.

## How coding runs use your provider keys

Your key stays in Tedix. When a coding run is routed to your own key or
gateway, Tedix gives the runner a short-lived credential for that run only. The
vendor bills you directly, and the run counts toward the provider's monthly
spend limit.

By default, each run that wants your key or gateway asks you to approve its
credential. To decide once, open the provider's **⋯** menu and choose **Use for
coding Work**, then confirm **Use for coding Work**. After that, runners get the
credential without asking, as long as the provider:

- is on,
- lists the model, and the model is not hidden, and
- is under its monthly spend limit.

Choose **Stop using for coding Work** from the same menu to go back to
approving each run. The **Overview** tab's **Coding Work** line shows which
mode is active.

Subscriptions and local models use no key from Tedix. They work only on the
machines that report them as ready.

A Work Item reaches a provider through a route or a model pin, for example
executor `opencode` with model `key/google/gemini-3.8-flash`. See
[Run coding Work on your own Bedrock key](./credits-and-billing.md#run-coding-work-on-your-own-bedrock-key)
for the details.

## What an administrator must allow

Who can do what depends on the role:

| Role              | What they can do                                                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner**         | Everything on the page, including turning providers and models on or off, replacing or removing keys, spend limits and **Use for coding Work** |
| **Admin**         | Add a new key provider or import OpenCode gateways. Other changes need an owner                                                                |
| **Everyone else** | View only. Controls that change settings are hidden or off                                                                                     |

For a coding run to use a model, an owner or admin must make sure that:

1. **The provider exists and is on.** An admin can add a key that passes its
   test call; an owner turns on a provider that is off.
2. **The model is on.** An owner turns it on in the **Models** tab.
3. **The key is stored.** The **Overview** tab shows **Missing** when the key
   is gone. Choose **Replace key**.
4. **The spend limit has room.** At the limit, calls stop until the UTC month
   resets or an owner raises it.
5. **The credential is approved.** Either an owner chooses **Use for coding
   Work** once, or someone approves each run when asked.
6. **A machine is ready**, for a subscription or local model: at least one
   runner machine reports it as signed in.

If a provider is on but not working, choose **Test connection** from its **⋯**
menu. It makes one short call and shows the model it used. It never turns the
provider on; do that with the switch.

## Check from the command line

`tedix providers list` shows each provider with its status and this month's
spend. `tedix models list` lists the models in the chat picker. Add
`--provider <vendor>` to show only one vendor's models, for example
`tedix models list --provider anthropic`. It takes a vendor name, not an id from
`tedix providers list`. Neither command shows a key. See
[Check providers and models from the command line](./providers.md#check-providers-and-models-from-the-command-line).
