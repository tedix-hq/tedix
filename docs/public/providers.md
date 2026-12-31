---
title: "Providers: your own keys, gateways and models"
description: "Choose which AI providers and models your organization uses for chat and coding, add your own keys and gateways, and set spend limits."
summary: "Settings > Providers for organization owners and admins: Tedix credits, own keys and gateways, model lists, spend limits, the background model and coding Work"
read_when:
  - Adding your organization's own model key or AI gateway
  - Deciding between Tedix credits and your own key
  - Setting a monthly spend limit on a key or gateway
  - Hiding a model from chat and coding
  - Choosing what agents use for coding Work
visibility: public
---

# Providers: your own keys, gateways and models

A provider is a place Tedix gets AI models from. Chat, tedis and coding agents
send their model calls to a provider, and that provider bills for them. Tedix
itself is one provider, paid with your Tedix credits. You can add your own:
a key from a model vendor such as Anthropic or Google, your own AI gateway,
a Codex or Claude plan signed in on one of your computers, or a model on your own machines.

To see your providers, open **Settings → Providers** in Tedix OS. Organization
owners can change everything on the page. Signed-in admins can add a new key
or import gateways from OpenCode. Other changes need an owner. Everyone else
has view access.

## Three ways to use your own AI

None of these uses Tedix credits. Under **Three ways to use your own AI**, the
page shows the same choice.

| Way                             | Good for                                | Who pays                           | What you need                                                               |
| ------------------------------- | --------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------- |
| **Your Claude or ChatGPT plan** | Your own chats                          | You, with the plan you have        | Tedix open on your computer, with Claude Code or Codex connected            |
| **An API key**                  | The whole team, tedis and schedules     | Your organization, to the provider | A key from a provider such as Anthropic. A Claude or ChatGPT plan has none. |
| **A model on your computer**    | Your own chats that should stay private | Nobody                             | Tedix open on your computer, with LM Studio or Ollama running a model       |

In a chat, open **Chat settings** and then **Model**. Models of your own are
listed under **Your own AI**, the others under **Uses Tedix credits**. If your
own model stops working, the chat says so and waits until you choose another.

To start new chats on your own AI, an organization owner or admin chooses a
model under **New chats start with** on **Settings > Providers**. After you add
your first own provider, the page offers this once; **Keep as it is** changes
nothing. Anyone can still pick another model in their chat. A model on your own
AI also runs schedules that have no model of their own.

## What the page shows

From the top:

- **New chats start with**: the model for new chats and for schedules without a
  model of their own. People can still pick another model in a chat.
- **Yours**: your own keys and gateways, and the plans and model servers that
  one of your computers has reported.
- **Included with Tedix**: models Tedix runs for you.
- **Available to set up**: plans and model servers that none of your computers
  has reported yet. Open this list to see what each one needs.
- **Tedix credits**: a switch for all AI that Tedix runs and bills to your
  credits.
- **Background model**: the model Tedix uses for small jobs, such as chat
  titles, default routing and conversation summaries.

Each row in the first two lists shows its kind, its status, a switch to turn
it on or off and, for your own keys and gateways, what it has cost this month.
The number on a row is its place in the order Tedix tries providers.

Click a row to open its details, which have three tabs:

- **Overview**: who pays, what the provider is used for, the key (only its last
  characters), the region or address, the last call and error, this month's
  spend against the limit, and the **Agent access** setting. For a subscription
  or a model on your own machines, it lists the machines that report it and
  whether each is signed in.
- **Models**: every model the provider offers and which ones are on.
- **Usage**: spend by day and by model.

The kinds are:

| Kind             | What it is                                                                                            | Who bills you           |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ----------------------- |
| **Included**     | Models Tedix runs for you                                                                             | Tedix, in credits       |
| **Your key**     | Your key from Amazon Bedrock, Anthropic, OpenAI, Azure OpenAI, Google Gemini or Cloudflare Workers AI | The vendor              |
| **Your gateway** | Your Cloudflare AI Gateway, OpenRouter, LiteLLM or Portkey                                            | Your gateway            |
| **Subscription** | A Codex, Claude, Devin or Antigravity plan signed in on one of your computers                         | Your plan               |
| **This Mac**     | OpenCode with a model server on your own computers                                                    | Nobody; it runs locally |

The status next to each provider says whether it works:

- **Working**: the last check or call succeeded.
- **Error**: the last check or call failed.
- **Not ready**: the provider is on, but its connection is not set up yet.
- **Off**: the provider is turned off, so chat and coding skip it.
- **Check pending**: the current key or address has no check result yet. Tedix checks it shortly after you save it.
- **Spend limit reached**: this month's estimated spend has hit the limit, so calls are blocked until the UTC month resets or the limit is raised.
- **Not checked**: you added this gateway, but have not tested its connection yet.
- **On**: Tedix runs this provider for you, but no recent call shows whether it works.
- **Needs a computer**: none of your computers reports this plan or model server right now.

Hover over the status to see what it is based on. Tedix checks your own keys and
gateways once a day. **Test connection** checks one right away and replaces the
earlier result. The status shows when that check or call ran, and a new key starts
without the old key's result.

Chat and coding use only providers that are on and models that are not
hidden. When more than one provider can serve a call, Tedix tries them in the
order of their numbers, starting with 1. To change the order, open a
provider's **⋯** menu and choose **Move up** or **Move down**. A key or gateway
you add appears under **Yours** right away and gets the last number.

The order counts when Tedix chooses the model, and between two keys from the
same vendor. For a model you choose yourself, your own key for that vendor
comes before Tedix's included account, wherever it is in the list.

The **History** tab lists every saved change to this page: who made it,
when, and what changed.

## Tedix credits or your own key

With **Tedix credits** on, Tedix may run AI for your organization and bill
it to your credits. See [Credits, plans and usage](./credits-and-billing.md)
for what that costs.

With your own key or gateway, the vendor or gateway bills you directly. Tedix
adds no fee and no credits move. Tedix still estimates what each call costs,
so it can show your spend and enforce your spend limit.

This also holds when your Tedix credits are used up: a chat, a tedi or a
repeating task whose model is your own keeps working. Only a step that needs
Tedix credits is refused, and it says why.

You can use both: keep Tedix credits on and add your own keys, and Tedix
tries them in the order explained above.

An owner can turn **Tedix credits** off to stop all AI that Tedix bills to
your credits. Then:

- Chat answers through Claude Code signed in on the sender's own computer.
  That computer needs the Tedix runner and a signed-in Claude Code. While it
  is offline, chat waits.
- Everything else, such as tedi runs and Home, uses your own keys and
  gateways. Where you have none, the call is refused with a message that
  says so.

## When your own key or gateway fails

In a chat, the reply stops and says why in plain words, and your message stays
in the conversation. For example:

- If your own key cannot be used, the reply says so: an organization owner tests
  or replaces it on **Settings > Providers**.
- "The model is busy or out of credits right now." Wait a moment and try again.
  An owner may need to add credit with the provider.
- "This model is not available right now." Pick another model and try again.
- "The model took too long to answer." Try again.

The provider's status on **Settings > Providers** shows its last error.

When a call to your own key or gateway fails because the vendor is
unavailable or out of credits or quota, the organization chooses what happens
next. Owners set this with **Fall back to Tedix included** on **Settings >
Providers**:

- **Off** (the default, shown as **Own providers only**): the call stops with
  the reason, and Tedix makes no call that is billed to your credits.
- **On**: the call moves to a model Tedix runs and bills to your credits. The
  chat says so under the reply: it names the key or gateway that failed, says
  why, and links to **Providers**. The run also records who paid before (your
  own provider) and who pays after (Tedix).

A call that Tedix pays for never moves to your own key or gateway. If Tedix
credits are off, a failing own key or gateway always stops the call.

Tedix picks the key before it sends a call. With two keys for the same vendor,
for example two Amazon Bedrock keys, it tries them in the order the page
shows. A key that lists the model comes before one that does not list it,
and a key that hides the model comes last. When a key cannot be used, because
it reached its monthly spend limit or needs testing, the call moves to the
next key. When no key is left, the choice above applies: the call stops, or
it moves to Tedix's account for that vendor and is billed to your credits.
The chat says this under the reply too.
A call pinned to one key, such as a coding route that names one key, stays
on that key. Each move is written to the organization's audit log as
`provider.transition`, with the provider and payer before and after.

## Speech: dictation, voice notes and spoken replies

Speech uses the same providers. When you have an **Azure OpenAI** or
**Cloudflare Workers AI** key on, transcription of dictation and voice
notes and spoken replies run on that key, in the order the page shows, and
your key pays. An Azure key needs a deployment named after the speech model,
for example `gpt-transcribe` for transcription and `gpt-4o-mini-tts` for
spoken replies. Without such a key, speech runs on Tedix's account and is
billed to your credits.

The same rules apply as for other calls. Each speech call on your key is
priced at Tedix's published rate for that speech model and counts toward
the key's spend limit. A key at its spend limit is skipped, and so is a key
with a spend limit when Tedix has no published rate for the speech model,
because its calls could not be counted. When your key fails, speech moves
to Tedix only if **Fall back to Tedix included** is on, and each move is
written to the audit log as `provider.transition`. Live voice calls always run on Tedix's account. If
your organization requires EU processing, Tedix sends no audio to any
provider, because no speech route is verified for EU processing yet.

Dictation in a chat also sends up to 50 names with the audio: tedis,
workspaces, projects and workspace apps the speaker can open. They help the
speech model spell those names. Someone else's private workspaces are never in
the list, and dictation still works when the model does not take one.

## PDF text: content sources, workspace files and Drive PDFs

On a local copy started with `bun run-local`, PDFs uploaded to a chat or
workspace are read on your computer. Selectable text keeps its page numbers.
No provider key is needed to read the file; chat replies still need a model.

In Tedix Cloud, reading text from a PDF, whether from a content source, a file uploaded to
a workspace or a Google Drive PDF, uses Workers AI document conversion. With
a **Cloudflare Workers AI** key on, the PDF is converted on your Cloudflare
account with that key, in the order the page shows. Without one, it is
converted on Tedix's account while Tedix credits are on. Cloudflare does not
charge for PDF conversion, so each conversion appears in usage at no cost.

A key at its spend limit is skipped, a move to Tedix follows **Fall back to
Tedix included**, and each move is written as `provider.transition`. If your
organization requires EU processing, no PDF is sent for conversion, because
no conversion route is verified for EU processing yet.

## Small decisions: Clef and Jev

Tedix makes many small yes-or-no and pick-one decisions with the Clef and
Jev models. Examples: which runner takes a Work Item, whether a new Work
proposal needs review, whether an agent's message needs you, and whether a
drafted reply may be sent. These decisions use the same providers. Clef runs
on your **Cloudflare Workers AI** key when you have one on, in the order the
page shows, and your key pays. Otherwise it runs on Tedix's Cloudflare
account and is billed to your credits. Jev runs only on Tedix's account.

A provider that hides the model is skipped, and so is a key at its spend
limit. Tedix moves to its own account after your key only if **Fall back to
Tedix included** is on. With Tedix credits off and no key that can run Clef,
nothing is sent. Each decision's cost shows under the provider that paid.
When no provider can make a decision, Tedix makes it without a model, as if
the model were unavailable. For example, Work routing then uses measured
results and rules, and a drafted reply waits for your review.

## Add your own key

1. Open **Settings → Providers** and choose **Add provider → Your key**.
2. Pick the **Provider**, for example **Anthropic**. The form says what each
   one is for and links to the page where you create a key. OpenAI and
   Anthropic also need credit on your API account there; a ChatGPT or Claude
   plan does not count.
3. If you like, enter a **Name** your team will recognize, for example
   `Team Anthropic`. If you leave it empty, Tedix uses the provider's name, for
   example `Anthropic (your key)`.
4. Fill in what the vendor needs:
   - **Anthropic**, **OpenAI** or **Google Gemini**: the **API key**.
   - **Amazon Bedrock**: the **Access key ID**, the **Secret access key** and,
     if you like, a **Region** such as `us-east-1` and a **Test model or
     inference profile (optional)**.
   - **Azure OpenAI**: the **Endpoint**, the **Deployment**, and the
     **API key**. Add the **Base model ID (optional)** if it differs from the
     deployment name.
   - **Cloudflare Workers AI**: the **Account ID** and an **API token**. Calls
     to fixed Workers AI models, such as `@cf/openai/gpt-oss-120b`, and speech
     (see above) then run on your Cloudflare account with your token. Auto
     Router calls still run on Tedix's account and use Tedix credits.
5. Save. Tedix stores the key encrypted and makes one short test call.
   The call goes straight to the key's vendor, account and region, and
   your key pays for it. It counts toward the provider's monthly spend
   limit and shows in its usage. If your organization requires EU
   processing and the key's endpoint is not a verified EU endpoint, or the
   provider already reached its spend limit, Tedix sends no test call and
   says why.

If the test call passes, the key is saved and on, and the model that answered
joins your chat model list. Choose **See its models** to turn models on or
off, or let new chats start with that model.

If it fails, nothing is saved, and the form says what to do next:

- **The key was refused**: copy the whole key again, or create a new one.
- **The account has no credit left**: add credit with the vendor, then choose
  **Save and test** again. The key stays in the form.
- **Too many requests**: wait a minute, then try again.

To check a saved key later, choose **Test connection** from its **⋯** menu.
**Test connection** never switches a provider on: if the provider is off, turn
it on with its switch.

Tedix never shows the key again, only its last four characters. To change it,
choose **Replace key** from the **⋯** menu.

Gemini models run only on your own Google Gemini key; Tedix has no Google
account of its own. Get a key from Google AI Studio.

Skills that make images or videos, judge a rendered video, or call Gemini
also use your Google key when one is on: your key pays and its spend limit
counts those calls. A video started on your key is checked and downloaded
with that same key. Without a Google key, these skill calls run on Tedix's
Google Cloud project and use Tedix credits; if you switched Tedix credits off,
they stop until you add a key.

## Add your own gateway

Only owners can use **Your gateway**. Signed-in owners and admins can use
**Import from OpenCode** to add gateways and models from an existing setup.

1. Choose **Add provider → Your gateway**.
2. Pick the **Gateway type**:
   - **OpenAI-compatible URL (OpenRouter, LiteLLM, Portkey)**: enter a
     **Name**, the **Address** (for example `https://openrouter.ai/api/v1`)
     and its **API key**.
   - **Cloudflare AI Gateway**: enter a **Name**, such as `Team Cloudflare`,
     your **Account ID** and **Gateway ID**, and a Cloudflare **API token**
     that can run AI Gateway. In **Model to test**, enter a provider and model
     your gateway can call, such as `openai/gpt-6-mini`.
3. If your gateway needs extra HTTP headers, add them under
   **Extra headers (optional)**, one `Name: value` per line.
4. Choose **Save and test**. Tedix lists the gateway's models and makes one
   short test call. If the call fails, nothing is saved: correct the details
   and try again.
5. Pick the models chat should offer and choose **Offer _n_ in chat**, for
   example **Offer 3 in chat**. You can add more models by id later.

Chat calls go straight to your gateway with your key, so they also show in
your gateway's own logs. If you already use OpenCode, choose
**Add provider → Import from OpenCode** and paste your `opencode.json` to add
its gateways and models in one step.

## Turn models on and off

Open a provider by clicking its row. The **Models** tab lists every model it
offers and shows how many are on.

- To hide models, select them and choose **Turn off**. Hidden models do not
  appear in chat and coding agents do not use them.
- To show them again, select them and choose **Turn on**.
- To add a model the list does not have, type its id in **Add a model by id**,
  for example `gemini-3.8-flash` on a Gemini key or
  `us.amazon.nova-micro-v1:0` on a Bedrock key.
- On keys and gateways that can list their models, **Refresh models** adds
  new ones. They start hidden, so nothing new reaches chat until you turn it
  on.

Watch for two warnings. **No tool calls** means the model cannot call tools,
so coding Work cannot use it; turn it off. **Retired?** means the public
[models.dev](https://models.dev) list no longer has it, so calls may fail.

Each model can also carry a short "good at" line. Clef, which picks a model
for each coding task, reads it. A model with a line shows **Recommended**.

## Set a spend limit

Each of your own keys and gateways can have a monthly spend limit in US
dollars.

1. Open the provider's **⋯** menu and choose **Set monthly spending limit…**.
2. Enter an amount, for example `200`, and choose **Save limit**.

Once this month's estimated spend reaches the limit, Tedix stops sending
calls to that provider until next month. To remove the limit, clear the field
and choose **Remove limit**. Chat calls and coding Work on the same key count
toward one limit.

The row shows this month's spend against the limit. The
provider's **Usage** tab breaks it down by day and by model. Tedix estimates
the cost from public prices, so your vendor's bill is the final figure.

## Try newer Claude versions on coding runners

Inherited runner policies automatically try newer minor versions of Opus,
Sonnet, Haiku and Fable. Saved policies keep their versions unless an owner
sets `modelUpgrades` at the top level of the runner policy. Keep the rest of
the policy when saving with `tedix work runner-policy-set`.

- `{"mode":"automatic"}` tries the latest stable minor version on the same
  provider. Both versions must appear on the runner. Bedrock also needs a
  budgeted credit pool and matching account and region prices with no increase
  for input, output, cache reads or cache writes.
- `{"mode":"approval"}` lists candidates in the runner's `model-upgrades`
  log. To allow a trial, add an `approved` map to this setting, for example
  `{"mode":"approval","approved":{"claudeAgent/claude-sonnet-5-5":"claudeAgent/claude-sonnet-5-6"}}`.
- `{"mode":"pinned"}` keeps every configured model. To exclude individual
  models in automatic mode, add their full IDs to the `pinned` array.

Clef can offer the new version on about 10% of low-risk Work. After three
verified successes that share rises to 50%. Ten verified successes open it
to all risk levels. Clef checks the last 30 days of results. A failure in
the first nine attempts, a success rate below 90%, or a drop of more than
five percentage points from the configured model stops the trial. The runner
also returns to the configured version if evidence expires. Work with an
explicit model requirement keeps it throughout.

## Pace vendor credits for coding Work

An organization owner can set `creditPool` on each provider entry in the
runner policy using `tedix work runner-policy-set`. Keep the rest of the
current policy when saving a revision. The standard OpenCode entries are
`opencode/amazon-bedrock` and `opencode/azure`.

- Set `originalUsd` and `expiresAt` for the grant.
- Keep `balance.remainingUsd` and `balance.asOf` current. If the pool has
  no automatic refresh, update both from the provider at least once every
  24 hours. Use UTC timestamps for the balance and expiry.
- To pace spending, set `budget.usd` and `budget.period` to `day` or `week`.
  Include the provider's spend so far in that window as
  `balance.windowSpentUsd`. Windows start at midnight UTC, on Monday for weeks.
- On a Bedrock pool, set `awsAccountId` to the AWS account the credits pay
  for. Clef then also counts coding chats, such as OpenCode sessions, that call
  Bedrock directly.
  Your own Bedrock key in the same account then shares this pool, so coding
  Work on the key follows its budget and balance too. The pool's provider must
  be on, and the key needs its account ID, which **Save and test** fills in.

### When balances refresh automatically

Every three hours Tedix checks enabled pools that have not expired. It
tries to refresh a connected pool if the balance is missing or at least
12 hours old.

- **Azure** needs a read-only billing profile linked to your organization
  and provider. The grant amount and expiry must match the pool. Adding
  an Azure model key alone does not set this up. Azure billing can lag,
  so Tedix compares the Azure reading with its own estimate based on
  recent Work. It uses the lower remaining balance and the higher spend
  for the current budget period.
- **Amazon Bedrock** needs `awsAccountId` and access to AWS Billing,
  the Bedrock usage meter and Cost Explorer. AWS updates its credit
  estimate about once a day. Tedix subtracts the last 48 hours of metered
  spend as a precaution, so the amount available for Work can be lower
  than the balance shown by AWS.

A successful refresh updates only `balance` in a new policy revision.
It preserves your budget and any changes you saved during the refresh.
If the read fails, Tedix keeps the previous balance. Check **Usage → Limits**
for the last reading. A balance becomes stale after 24 hours.

### How Tedix decides whether Work can start

Clef adds recorded metered Work costs since the balance reading to estimate
how much is left and how fast the pool is being used. With `awsAccountId`, it
instead counts every call the Bedrock usage meter recorded for that account,
Work and chats alike, and adds Work costs only after the meter's latest
reading, so each call counts once. The meter usually records a call within
40 minutes; it then shows under **Usage → Providers → Amazon Bedrock**. If the meter has not
read the account in the last two hours, Clef treats the pool's spend as
unavailable. Other vendor charges are reflected when you refresh the balance.
Clef holds a configured route when the pool runs ahead of its budget, runs
out, expires, lacks a current balance, or its spend is unavailable. Work
pinned to a model on the pool waits for the same reasons, and its readiness
names the pool. Open
**Usage → Limits** to see each pool's estimated spend against its budget and
when its balance was read.

## Choose the background model

**Background model** picks the model for small jobs such as chat titles,
conversation summaries, Work result summaries and decision-card wording. With
**Platform default** selected, Home picks an eligible model in your Providers
order. If Home cannot use the route, it uses its ordinary title, summary or
card without a model.

Only eligible models from providers that are on appear in the list. You can
use models from your own gateway, or from Anthropic, OpenAI or Google Gemini
with your own key. With Tedix credits off, Amazon Bedrock, Azure OpenAI and
Workers AI also require your own key.

## Pin a tedi evidence judge

An organization owner can set `judge.modelRef` in the runner policy using
`tedix work runner-policy-set`. Pick a fixed model from your enabled Providers
and check it against known verdicts before pinning it. The judge uses that
model independently of chat and background jobs. Its calls follow the
provider's key, gateway, billing and spend limits.

If the pinned model is no longer in the organization's catalog, the judge
stops unless the policy names a tested replacement in
`judge.equivalentModelRef`. Once a turn selects a model, an admission denial
or provider failure stops that turn.

## Search and memory ranking

Indexing and searching your content, CMS site search and memory ranking send
text to Workers AI models. Each call goes through the same checks as chat
before anything is sent: your data residency setting, your spend limits and
who pays.

- **Memory ranking** runs on your Workers AI key when Providers send Workers
  AI to it, and on Tedix credits otherwise.
- **Content and CMS search** run on Tedix's Cloudflare account and use Tedix
  credits, even when you have a Workers AI key: that key cannot reach
  Tedix's search index. With Tedix credits off, indexing and search stop
  with a message.
- An organization that requires EU processing cannot use these features yet:
  Workers AI has no verified EU route. Nothing is sent. Memory recall still
  works, without ranking.

The usage shows on the organization that paid. Tedix's own public docs
search is separate and is not billed to you.

## What agents use for coding Work

Coding Work runs on a runner machine, not in Tedix. The agent there uses one
of these:

- **A plan on the runner**, such as Codex or Claude. Add it with
  **Add provider → Subscription**. Someone signs in to the plan on that
  machine; Tedix never holds the login. The provider's **Overview** tab shows
  which machines are ready and how to sign in on one that is not.
- **A model on your own machines**, through OpenCode. Add it with
  **Add provider → Local**.
- **Your own key or gateway**. An Amazon Bedrock, Anthropic, OpenAI, Google
  Gemini or Azure OpenAI key, or any of your gateways, can serve coding Work.
  Each run gets a short-lived credential for that run only; your key stays in
  Tedix.

By default, each coding task that wants your key or gateway asks you to approve
its credential. To decide once, choose **Allow automatic access…** from the
provider's **⋯** menu and confirm. Runners then get the credential without
asking, as long as the provider is on, lists the model and is under its spend
limit. Choose **Ask before each coding task** from the same menu to turn it off.
The **Overview** tab's **Agent access** line shows which mode is active.
Subscriptions and local models use no key from Tedix. They work only on the
machines that report them as ready.

A Work Item reaches a provider through a route or a model pin, for example
executor `opencode` with model `key/google/gemini-3.8-flash`. The
[credits page](./credits-and-billing.md#run-coding-work-on-your-own-bedrock-key)
has the details for each kind of key.

For a coding run to use a model on your key or gateway, all of these must be
true:

1. **The provider exists and is on.** An admin can add a key that passes its
   test call; an owner turns on a provider that is off.
2. **The model is on.** An owner turns it on in the **Models** tab.
3. **The key is stored.** The **Overview** tab shows **Missing** when the key
   is gone. Choose **Replace key**.
4. **The spend limit has room.** At the limit, calls stop until the UTC month
   resets or an owner raises it.
5. **The credential is approved.** Either an owner chooses **Allow automatic
   access…** once, or someone approves each task when asked.

For a subscription or local model, at least one runner machine must also report
it as signed in. If a provider is on but not working, choose **Test
connection** from its **⋯** menu. It makes one short call and shows the model it
used. It never turns the provider on; do that with the switch.

## Check providers and models from the command line

The Tedix command-line tool can show the same information without opening
the page:

- `tedix providers list` shows each provider with its id, kind, whether it
  is on or off, its status and this month's estimated spend. Spend shows for
  your own keys and gateways; other kinds show `-`. The status (**working**,
  **error**, **spend limit reached**, **not checked** or **off**) is **spend
  limit reached** when this month's spend is at or over the provider's limit.
  Otherwise it follows the latest scheduled connection check, and without one
  the last recorded calls. It can still differ from the page, which also reads
  runner reports.
- `tedix providers test <id>` makes one short live call through your own key
  or gateway, the same test as **Test connection** on the page, and prints
  the model it called and the result. It needs an owner login, and it does
  not switch the provider on, even when the test passes. Turn it on on the
  page.
- `tedix models list` lists the models the chat model picker offers, in the
  picker's order: what each is good for, its context size, its cost per
  million tokens, which one is the default and whether each can run now. The
  cost is in Tedix credits, or your provider's own price for a model on your
  own AI. Add
  `--provider <vendor>`, for example `--provider anthropic`, to show one
  vendor's models. It takes a vendor name, not an id from
  `tedix providers list`.

Add `--json` to any of them for machine-readable output. None of these
commands ever shows a key.

## Check your data residency setting

Chat, search and memory ranking check each model call against your
organization's data residency setting before anything is sent. The setting is
either **EU only** or **Unrestricted**. Owners and admins change it in the
**Data residency** section of the organization settings page in Tedix OS. The
command line only reads it:

- `tedix residency show` prints the setting for the organization you are signed
  in to, for example `Model data residency: EU only`. With `--json` it also
  returns the revision and who last changed it and when.
- `tedix residency providers` lists the providers the residency check knows
  about. Each line shows the provider's key and revision, who runs it, whether
  its jurisdiction is `eu`, `global` or `unknown`, and whether it is enabled.
  This command needs platform admin access; a normal organization login is
  refused.

Add `--json` to either command for machine-readable output.

## Remove a provider

Choose **Remove…** from the provider's **⋯** menu. Tedix first lists what
still uses it, such as chat models, Work routes or machines, and asks you to
confirm each one. Removing your own key or gateway also deletes its stored key.
Chats that used its models stop: each one says that its model is gone and asks
the person to choose another before it answers again. The same holds for a
tedi set to one of its models and for new chats that start on one. Nothing
moves to Tedix credits by itself, also when Tedix offers the same model.
A repeating task in a chat is paused and says so once. The owner of a tedi that
stops gets one message, which names the tedi and the model to replace. If you
add the provider again, the choices work again.
Providers that Tedix lists for every organization cannot be removed; turn
them off instead.
