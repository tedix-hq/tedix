---
sidebar:
  order: 33
title: "Chat with agents"
topic: "Platform"
resource_type: guide
description: "Start a chat in Tedix OS, pick who answers, attach files, answer approval cards, steer or stop a run, and find past conversations."
summary: "How an organization member starts and runs a chat with an agent, and how to find it again"
read_when:
  - Starting a chat with an agent in Tedix OS
  - Attaching files, choosing a model, or answering an approval card in chat
  - Stopping, steering or finding an earlier conversation
visibility: public
---

# Chat with agents

Chat is where you ask your organization's agents for help. An agent is an AI
assistant that can use tools to carry out tasks under your organization's
access rules. The **Workspace agent** answers unless you choose someone else. A
**tedi** is a named agent your organization has set up for a specific job, such
as checking orders or drafting replies.

Open **Chat** in your organization's Tedix OS, or go to `/chat`. Chat needs an
account in an organization you belong to. Your role decides which tools and
approvals you can use.

## Start a chat

1. Open **Chat**. Opening `/chat` starts a new conversation.
2. Type your request in the message box. For another agent, select **Agent**
   below the text and pick a tedi. The button then shows its name.
3. Press **Enter** to send, or **Shift+Enter** for a new line. See
   [Format a message](#format-a-message).

To start again without losing older chats, choose **New** above the
conversation list.

Text you have typed but not sent stays in its chat while the browser tab is
open. In the Mac app it also stays when you quit or restart to update. Signing
out removes it.

To set a draft and its files aside, press **Cmd+S** (**Ctrl+S** on Windows and
Linux) in a workspace chat or side chat, or choose **Stash draft** in **Chat
settings**. Press the keys again in an empty box to
bring the draft back, or to choose one if you set several aside. The stash
stays in this browser after a reload, and signing out removes it.

After a reply, an empty box can show one suggested next message. Press **Tab**
to use it or **Escape** to dismiss it. Nothing is sent until you send it. To
turn suggestions off, open your account preferences and set **Suggest next
message** to **Off**.

Each new chat is saved in **Chats**, your private workspace, so only you can see
it unless you move it. Messages you send with `tedix ask`, from the command line
or through a coding agent are kept there too, and you can continue them here. To
start a chat somewhere else, select **Chats** below the text and choose a
workspace. You can also start a chat from a workspace; see
[Keep chats, files and apps together in a workspace](./workspaces.md).

## Start a chat without memory

For something Tedix should neither connect to what it knows about you nor keep:

1. Start a new chat.
2. Select the ghost button, **Chat without memory**, beside the message box. A
   note above your message confirms it.
3. Send your message.

In that chat, no agent reads or saves what Tedix remembers: facts, notes,
decisions or your priorities. Rules kept in Brain are not brought up either. What
agents may do, and what needs approval, stays the same. The note stays at the
top, and side chats and forks of the chat work the same way.

You make the choice when the chat starts, and it stays that way. To use memory,
start another chat.

It is still a normal chat in other ways:

- It stays in your list, and search finds it, until you delete it.
- Everyone who can open the workspace can read it.
- A task, file or approval you make from it is saved as usual.
- If you link it with **@** in another chat, the agent there can read it, and
  that chat can be remembered.

## Edit an earlier message

Point at one of your messages and choose **Edit from here**. After you
confirm, that message and everything after it leave the chat, and the agent no
longer uses them. Your message and its files go back to the message box so you
can change them and send again.

Changes already made are not undone: edited files, sent messages and scheduled
tasks stay as they are.

To edit, first stop a reply that is still being written and approve or reject
any waiting change. If someone else wrote after your message, fork from an
earlier reply instead.

## Fork a chat from a reply

Choose **Fork from here** under any reply. Tedix opens a new chat that holds
the conversation up to that reply, with a link back to the chat it came from.
The original chat stays as it is.

## Format a message

In a workspace chat, the message box shows Markdown formatting as you type:
headings, bold, lists, quotes and code blocks. The marks you typed appear again
when the cursor reaches them, and the agent receives the text exactly as typed.

- **Shift+Enter** starts the next list item or quoted line. On an empty one it
  leaves the list or quote.
- **Tab** and **Shift+Tab** nest a list item or bring it back.
- Inside a code block, **Enter** adds a line. Type the closing three backticks
  and press **Enter**, or leave two blank lines, to continue below the block.
  **Cmd+Enter** or **Ctrl+Enter** sends from inside it.

To type in a plain text box instead, open **Chat settings** (the gear in the
message box) and turn off **Format as you type**. The choice is kept in this
browser.

## Carry an answer into a new chat

To act on a decision without typing it again, choose **Continue in new
chat** under the answer. Tedix opens a new chat in your private workspace. The
message box holds the quoted answer and a link to the chat it came from, and
the agent that gave the answer stays selected if it is available to you.

Edit the text, add your request, and press **Send** when you are ready.
Nothing is sent before that, and nothing is added to the original chat.

To cancel, choose **Back to source chat**. The quoted draft is kept in this
browser tab; choose **Continue in new chat** on the same answer to return to
it. Unsent text in your other chats doesn't change.

## Continue a ChatGPT or Claude conversation

First ask [ChatGPT](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data)
or [Claude](https://support.claude.com/en/articles/9450526-export-your-claude-data)
for an export of your data, then download the .zip file. You don't need to unzip
it. Tedix can't read ChatGPT or Claude share links.

1. Choose **Import** beside **New** in the conversation list, then **Choose
   file**, and pick the .zip file. A conversations `.json` file from inside it
   works too.
2. Select the conversations you want, or use **Select all**. You can search by
   title. To read one first, select only that one and choose **Preview**.
3. Choose **Import**. Keep the window open until it's done. **Stop** ends the
   import after the current conversation; what is already imported stays.

You then see how many conversations were imported, were already there, or
failed, with the reason for each failure. **Try again** repeats only the ones
that failed or hadn't started. **Import more** goes back to the list without
choosing the file again.

You can import the same export, or a newer one, again. A conversation you
already have isn't copied; its chat only gets the new messages. If Tedix can't
match a conversation to the chat you have, it counts as failed. Choose
**Preview** next to it to import it as a separate chat.

If the file holds only one conversation, Tedix shows its preview right away.
Choose **Import and open chat** to save it.

Tedix saves the conversations in your private Chats workspace. Imported replies
are labelled ChatGPT or Claude; attachments and tool activity aren't imported.
Choose an organization model and send a follow-up when you're ready. The file is
read on your device, and only the conversations you import are sent to Tedix.

## Continue a T3 thread

On the computer that runs the T3 app, save the thread to a file. Find its ID
with `t3 thread list`, then run:

```sh
t3 thread show <thread id> --messages 100000 --json > conversation.json
```

Keep `--messages`: without it, the file holds only the latest 10 messages.
Choose **Import** beside **New**, then **Choose file**, and pick
`conversation.json`.
A thread file (`.jsonl`) that the T3 app attached to a message works too.

The preview names the T3 app as the source and shows who wrote each message: a
person, another agent, or the app itself. Tool activity and hidden messages are
left out. Keys and passwords that Tedix recognizes are replaced with
`[Secret removed]`. It can miss some, so read the preview before you import.

A long thread is saved as several chats, numbered `1/3`, `2/3` and so on. Look
through each part in the preview. After the import, Tedix opens the last part,
where you can continue. **Previous part** and **Next part** in each chat lead to
the others. Each chat is private to you, and a reply uses only the messages of
the chat you send it in.

Replies the T3 app was still writing when you saved the file are left out. Save
the thread again later and update the chat to add them.

### Add files

The thread file names attached files but doesn't contain them. The preview lists
each missing file with the message it belongs to. Select **Choose file** to add
one from your computer, up to 5 for each message and 200 MiB for each file.
Tedix never opens a path or a web address it finds in the thread. A file you
don't choose is marked `[File not included]`, and you can add it later.

Only a thread file (`.jsonl`) names attached files. `conversation.json` doesn't.

### Update an imported thread

1. Save the thread to a file again, the same way as the first time.
2. Choose **Import**, then **Choose file**, and pick the new file.
3. Check the preview. It names the chat to update and shows only the new
   messages and the files that are still missing.
4. Select **Update and open chat**.

New messages go to the end of the chat. Your replies, files, chat name and pin
stay as they are, and choosing the same file twice adds nothing. If a message
has different text in the new file, the chat keeps the text you imported.

Tedix updates a chat only when every message it already has is in the new file,
in the same order. An older file, a file with only the latest messages or a
rewound thread doesn't qualify. You can then import the file as a separate chat.
If two of your chats fit the file, delete the one you don't need first.

A side conversation has its own thread, so it becomes its own chat and never
changes the chat of the thread it started from.

Updates go one way and only when you choose a file. Tedix doesn't watch the
thread or send anything to the T3 app, so there is nothing to turn off.

You can update a chat while it is in your private Chats workspace. Chats
imported before this option existed can't be updated; import the thread again to
get a chat that can.

### Earlier imports

If you imported a T3 thread earlier through the ChatGPT format, a chat that
opens with that import's note now names the T3 app as its source. Its text, your
replies and your pins don't change.

## Pick a tedi or model

- **Who answers:** Select **Agent** (or the name shown there) below the text
  and choose **Workspace agent** or one of the tedis listed. Choose a tedi when
  you know which one should handle the job.
- **Which model:** Open **Chat settings** (the gear in the message box) and
  choose under **Model**. Each model says what it is good for, for example
  "For everyday work", whether it reads pictures and what it costs. If you are
  not sure, keep the one marked **Default**. The model you choose here
  answers in chat; a tedi does its tasks with the model on its own page. Starred
  models come first, then the ones you used last. A model you cannot use now is listed at the end with the
  reason. A model paid with Tedix credits shows its
  price in credits when one is published; very long messages can cost more. A
  model on your own AI shows the provider's own price. If an older chat used a
  Tedix model that is no longer offered, the message box says so and names the
  one that answers next. To get answers from more than one model, see
  [Compare two models](#compare-two-models). **Cmd+Shift+M** (**Ctrl+Shift+M**)
  opens the list from the keyboard, and **Cmd+Shift+A** (**Ctrl+Shift+A**)
  opens the approval modes. Your organization's plan and limits still
  apply; see [Check credits, plans and usage](./credits-and-billing.md).
- **How hard it thinks:** Under **Effort** in **Chat settings**, choose a level
  from **None** to **Maximum**, or leave it on **Default**. Higher effort uses
  more credits.
- **Who sees the chat:** The tedi's answers and any approvals appear in the
  same conversation, so you can review them in one place.

## Compare two models

Ask one question to two of the models your organization allows, and continue
with the answer you prefer.

1. Open **Chat settings** and choose under **Model**.
2. Hold **Shift** while you select a second model. On a phone, tap **+** beside
   it.
3. Check the note above your message. Two answers cost about twice as much as
   one, and the note gives an estimate in Tedix credits. It is a planning
   figure, not a price: long answers can cost more. A model on your own AI uses
   no Tedix credits.
4. Send your message. The two answers appear side by side, or one above the
   other on a phone.
5. Select **Stop** to stop both at once.
6. Select **Keep this answer** under the one you want, and continue there.

Each answer is a chat of its own, with the same access as any other chat. The
one you don't keep stays in your chats, and **Read the other answer** above the
message box opens it. In a chat you have already started, the second model
answers in a fork that holds the conversation so far.

If a model asks for approval while you compare, the card appears as usual. To
answer a question from a model, keep its answer first. The side-by-side view is
remembered in the browser you used; elsewhere you see two separate chats.

In a new chat you can pick up to four models. With three or four, each answers
in its own chat and there is no side-by-side view.

## Keep your current priorities

Tell the tedi or the workspace agent what matters most to you now, such as
"My priority this month is the pilot". It shows you the lines it would save
and asks first. Nothing is saved until you agree. A new priority goes on top,
and the ones you saved before stay. If you have saved nothing,
ask "What's the focus and goals?" to get a short draft you can correct.

Your priorities then come first when you ask about focus or goals in a new
chat, with the date you confirmed them. After them come your areas' goals,
then current Work. The answer says which it used.

Only you see them, and only in chats nobody else can open. In a shared
workspace the answer uses area goals instead. You can add a priority from a
shared chat, but what you write there is visible to the people in it.

To change or remove your priorities, ask in a private chat, or open **Settings**,
then **What Tedix knows**.

## Change your settings by asking

In a chat in your own private workspace, ask the workspace agent or the tedi you
picked to check or change your settings. For example: "Use the dark theme",
"Turn off budget alerts", "Which computers are linked?" or "Which agent handles
this project?" The agent can do only what you can do yourself.

- **Follows your approval mode:** your display name, and preferences such as
  theme, language, time zone, notifications and the model or tedi for new chats.
- **Always asks on a card:** which agents and models your organization prefers
  for its tasks (organization owners only), moving a tedi's tested version one
  step closer to use, and sending a request to Tedix Support. The card shows
  what is changed or sent.
- **Only you can do:** link or unlink a computer, let a tedi use a computer tool,
  connect or disconnect agents, change your picture or sign-in methods, and
  choose what agents may do without asking. The agent gives you a link to the
  page. Turning the runner on or off, device permissions and updates are in the
  desktop app on that computer.

In a workspace other people can open, the agent can't read or change your
settings.

## Attach files

Select **Attach files** in the message box. You can also paste
files or drop files and folders onto the chat. A message can include up to 100
files. If some don't fit, the message box names the files it left out.
For a long list, select the file count to open it, before or after sending.
Before you send, select **×** beside a file to remove it. The agent sees the
names of all the files you sent and can open the files it needs.

Pasting 32 KiB of text or more attaches it as a text file. Press
**Cmd+Shift+V** (**Ctrl+Shift+V**) to paste it into the message instead.

Older Home conversations still have a five-file limit. In one that belongs to a
workspace, **Upload to this workspace** saves a file there and adds a link to
your message. Some models
cannot read images. If the send button is unavailable after you attach an
image, choose another model or remove the image.

In any chat, type **/** on a new line or **$** anywhere to pick a skill. Type
**:** and part of a skill's name to put its instructions into your message
instead, so you can change them before you send. Older Home conversations
also have a **+** menu for skills, commands, **Read from connected app**, and
**Create Document**, **Create Spreadsheet** or **Create Presentation**. A
command or a Create choice adds a sentence to your message, so you can add your
own details before you send.

### Quote part of a reply

Select text in a reply and choose **Quote**, or **Comment** to say something
about it. The quote waits above the message box. Add as many as you like,
select one to read it in full or change its comment, or remove it with **×**.
They go out ahead of your message when you send it.

### Mention a project or a model

Type **@** and part of its name. A project is sent as a link, so the agent
knows which one you mean. A model is sent with its exact name, for example
when you ask for a task to run on it. Mentioning a model does not change the
one that answers you.

### Add a file of the workspace by name

In a workspace chat, type **@** and part of a file's name, then choose the file.
It is added to the message, the same as with **Add files**, and its name is
written where you typed. The agent reads the version of the file that is current
when it opens it. Matching people and tedis come first in the list.

### Mention another chat

Type **@** and part of a chat's title, drag the chat from the list onto the
message box, or paste a link you copied with **Copy link**. The agent reads that
chat when it needs it. If only you can open it and others can open this one,
Tedix asks before it sends.

## Make a task from a message

Point at a message and choose **Make a task**. The new task form opens with the
message filled in. Check the name, choose who should do it if you can, and
choose **Create task**. This works without an agent, so you can use it when
your credits are used up. An organization owner or admin accepts the task
before work begins.

## Pin a message

In a long chat, pin what people will need again, such as an agreed price or a
link. Choose the **Pin message** button on a message or a reply, add a short
note about why if you like, and choose **Pin**.

**Pinned** then appears at the top of the chat with the number of pins. Open it
to see each note, the start of the message, and who pinned it. Choose a row to
jump to that message, or the unpin button beside it to remove the pin. Unpinning
removes it for everyone.

Everyone who can open the chat sees the same pins, so in a private chat only you
do. Anyone who can write in the chat can pin and unpin. Pinning sends no message
and no notification. A guest you share a chat with does not see pins. A chat
holds up to 50 pins, and a pin goes away when its message is removed with
**Edit from here**.

You can also ask the agent, for example "Pin the reply with the agreed price".
This is different from **Pin** in a chat's menu, which keeps the whole chat at
the top of your list.

## Share a message as a link

Point at a message you sent and choose **Copy prompt link**. The link opens a
new chat with that message filled in. Nothing is sent until the person who
opens it presses **Send**, and they need access to your organization. For a
message you have not sent yet, open **Chat settings** and choose **Copy prompt
link**. Attached files are not part of the link.

You can also write such a link yourself, with your organization's own address:

```text
https://your-organization.os.tedix.dev/chat?prompt=Plan%20my%20week
```

A link carries up to 8,000 characters. Characters a reader cannot see are left
out.

## Answer an approval card

When an agent needs permission for an action, a yellow card appears in the
conversation. It names the action, the agent that asked, and when the
request expires. Open **Details** to see the exact arguments before you decide.

- **Approve** allows this one action. The agent continues.
- **Deny** stops the action. The agent is told you declined.
- **Approve all like this in this turn** also allows the same kind of action
  until the reply ends. It appears for some actions only.
- **Always allow** appears for some commands on your own computer. You can
  remove such a rule in **Chat settings**.

On a suggested change to an app, the choices are **Accept** and **Reject**.
Older Home conversations show **Reject** instead of **Deny**, and may offer
**Decide for me** or **Always allow this session**.

If a card says **Your account cannot decide this approval**, ask an owner or
admin in your organization to review it. Sign-in and consent requests are
always for you, never for an agent.

Some cards in a workspace chat say **Open approval** instead. A tedi shows one
when an action with its own tools needs a person's decision. That request is
answered on the Work page by an owner or admin, and the tedi can never answer it
itself. Only an owner or admin can ask a tedi for such an action. For anyone
else no card appears, and the tedi says whom to ask. The chat hears the answer
by itself, usually within a few minutes:

- **Approved.** Tedix runs the action once, using only the access the tedi still
  has. The agent then says whether it worked and continues with the rest of what
  you asked.
- **Refused or expired.** The agent says what it will not do, with the reason if
  one was given. It does not ask again by itself.

The chat gets no message if you archived or deleted it first.

The decision is saved with the request. To check what happened afterward, open
the linked Work Item or see [Answer what needs you](./needs-you.md) and
[Review who did what in the audit log](./audit-log.md).

## See and undo changes from a reply

Under a workspace chat reply, open **Changes from this reply**. The list
shows the changes recorded for that reply, with links to the files, apps and
tasks. On a file, sheet or published app update, choose **Compare versions**
to see the saved before and after. If an older version is unavailable, the
comparison says so.

Choose **Undo** beside one change, or select several and choose **Undo
selected**. Undo restores an earlier version as a new save, or archives a
file the reply created. It skips a file or app with a newer version and
tells you what was skipped. A change you undid stays marked **Undone**, also
after a reload, and is not offered again. To see the newer edit, open the item
and view its version history. Changes without a safe undo, such as a sent email, are
marked in the list. For task changes, follow the link to the task's activity.

To try it without a model call or real data, open the **Checkout comparison**
chat in the sample **Reddit opportunities** workspace and look beneath the latest reply. **Checkout
totals** can be restored, **Supplier comparison** has a newer edit, and the
sample email cannot be undone.

## Follow a Work Item from a workspace chat

In a workspace chat, ask the agent to follow a Work Item until it finishes or
needs you, for example "Follow this task and tell me when it is done". You can
then leave. The chat gets one message with a link to the Work Item when the
first of these happens:

- **It finished.** The message says whether a Check passed and links its
  evidence. A change that is on main but was not verified is described that way.
- **It was cancelled.**
- **It needs you.** A question or approval is waiting for you, and the message
  links it. The agent never answers or approves it for you.
- **The follow ended.** It lasts 7 days unless you ask for another period, up
  to 30 days.

The chat does not send a second message when the Work Item moves on. Instead,
the message changes to say where the Work Item stands now. For example, once
you have answered a question and the result has passed its Check, the message
gives the result and links its evidence. What it said before stays below as
**Earlier update**. If the chat was open the whole time, reload it to see the
latest state.

When an agent reports finished work, the first lines say what changed and what
you can do now. Release IDs, file paths and test output are under **Details**,
which stays closed until you open it.

If the Work Item has already finished or already needs you, the agent says so
at once. Ask it to stop following at any time. If the chat can no longer open
the Work Item, the message says only that.

## Let a tedi use a site you signed in to

A tedi can open a site with your sign-in while your computer is off. You sign
in yourself, in a browser that runs in the cloud:

1. In a chat with the tedi, open **Browser** from the side panel and go to the
   site.
2. Sign in on the page. Your password and codes go to the site, not to the tedi.
3. Choose **Keep me signed in** below the address. Check the site's name.
4. Turn on **Let this Tedi use it** if the tedi may open the site as you, then
   confirm. It is off until you turn it on.

After that, ask in a chat with that tedi, for example "Open
shop.example and tell me what I ordered last". It also works from a schedule you
wrote. The tedi can read the page, click and fill in forms on that one site. It
cannot see your password or your cookies, open another site with them, or
download files. The chat shows a step each time it opens the site.

- **Only you.** Another person's chats and schedules never use your sign-in,
  even with the same tedi. A chat that other people can open uses it only for
  your own messages. If someone else edits your
  schedule, it stops using your sign-in.
- **What the tedi reads can appear in its answers** and in what it remembers.
  Allow only a tedi you trust with that site.
- **Remove it** under **Settings**, **Preferences**, **Saved sign-ins**. The
  stored sign-in is deleted and no tedi can use it again. **Stop** there ends it
  for one tedi. The site may still count you as signed in, so sign out on the
  site too if you want that session to end.

A saved sign-in lasts up to 90 days. The site can end it sooner; the tedi then
asks you to sign in again. Some sites sign you in on a different address, or ask
again when the browser changes. Those need you each time.

### In a factory, scheduled skill or Work run

A tedi can use a sign-in you saved and allowed for it when your factory or
skill schedule fires, or when it runs Work you created and assigned to it.
The run history records each use. Another person's automation cannot use
your sign-in, and a change by someone else ends your sign-in access for that
automation. Older schedules without a recorded author need you to save
their schedule again with a change before they can use your sign-ins.

The same controls under **Saved sign-ins** apply to runs already in progress:
removing a sign-in or stopping access for a tedi takes effect on its next
action. The tedi may still ask you to sign in again if the site requires it.

### In a workspace other people can open

The cloud browser is yours alone in a shared workspace too. Only you see and
control it, and a message from someone else in the same chat never uses your
browser or your sign-ins. What the tedi reads or does there appears in the
chat, for everyone who can open it.

A tedi you allowed for a site uses that saved sign-in when you ask in a shared
chat too; there is no extra step. If you opened a page without a saved
sign-in, ask the tedi in chat to work on it. The tedi takes control when it
uses the browser. Choose **Take control** to get it back.

When you ask the tedi to send, post, buy or delete something on the site, it
can carry out that step without asking again. You can see what it did in the
chat. Password, code and card fields stay with you.

The tedi's own connected accounts and reminders still need a chat private to
you.

## Look at a page beside the chat

In a private chat, ask the tedi to open a page next to the conversation. For a
website managed in Tedix, a draft preview opens there after you approve it.

You can scroll the page with your mouse wheel, a swipe or the arrow keys while
the tedi has control. Clicking and typing stay off until you choose **Take
control**. A draft preview only scrolls. It closes when the tedi opens another
page for you, or when you choose **Close this browser** in its menu.

If you have control, just ask the tedi to open a page. A browser holding a
saved sign-in stays yours. If the tedi paused for a step only you can do,
finish that step and choose **Let Tedi continue** in the Browser panel.

## Ask about a page in the cloud browser

The cloud browser cannot save downloads. On a Mac, open the workspace in
Tedix Desktop, open the site in a Desktop browser tab and download the file.
Choose **Save to workspace Files**. Workspace members can see the file and
its source address. See [download limits and options](./mac-machine-tools.md#save-a-file-you-download-in-a-browser-tab).

While you have control of the browser in a chat's side panel, choose the speech
bubble in its toolbar:

- **Ask about this page** adds the page's title, address and readable text to
  your message.
- **Ask about selection** adds the text you selected.
- **Click an element to ask about** shows a still picture of the page. Click or
  tap something in it to add its text and a small picture of it. The click is
  answered from the picture you see, even if the page changes meanwhile.

Each one appears as a file in the message box. Open it to see exactly what it
says, or remove it. Nothing is sent until you press Send. What you typed in
fields is left out, and password, code and card fields are blacked out in the
picture. While the tedi has control, choose **Take control** first.

## Stop, steer or retry a run

While an agent is working, the send button becomes a **Stop** button. Select it
to stop the run. It shows **Stopping** while the stop is in progress.

To change direction, type a new message while the run is still going and send
it. The agent reads it at its next step. Use this to correct a detail, not to
start a new topic; for a new topic, wait for the run to end or stop it first.

To have the agent finish its reply first, press **Cmd+Enter** (**Ctrl+Enter**)
instead. To swap the two keys, open **Chat settings** and set **Enter while the
agent works** to **Queue**.

In workspace chats, follow-ups the agent has not read yet stay above the
message box, with the next one and the number waiting. Select **Show all** to
see the rest. On your own follow-ups you can choose **Send next**, **Edit** or
**Remove** until the agent picks them up. Editing changes the words; attached
files stay. If you lose the connection, the list says so, and messages you
send meanwhile go out when chat reconnects.

A message sent without a connection also goes out if you leave the chat, or
close the tab and open Tedix again in the same browser within a day. After a
day it is back in the message box instead, so you can decide. Further messages
behind it return to the message box when you close the tab. Signing out removes
messages that were not sent.

If a run fails, choose **Try again** on it.

To keep long chats short, turn on **Hide steps of finished replies** in **Chat
settings**. You then see the answers without the steps that led to them.

## Hear a reply read aloud

Under a finished reply in a workspace chat, choose **Read aloud** (the speaker
icon). A small player above the message box lets you pause, stop and change the
speed. Code blocks are skipped. Leaving the chat stops the reading.

The paragraph and the word being read are marked, and the chat scrolls along
until you scroll yourself. **Back to the word** returns to the place. Click any
word of the reply to continue from there, or select text and choose **Read from
here**. Some device voices do not report each word; then only the paragraph is
marked.

Your device's own voices do the reading, so the reply's text is not sent to a
speech service. If your device has no voice of its own, Tedix says so instead
of reading.

## Catch up

Choose **Catch up** at the top of a chat. **What's new** shows what changed in
the workspace, **Waiting for you** what needs your answer, and **Memory** what
tedis remember about the workspace and whether they learn from its chats. See
[Correct or delete a fact](./brain.md#correct-or-delete-a-fact).

## Find past conversations

- **Search:** Type in the search box above the conversation list. Search looks
  at titles and, for workspace chats, at the words in your messages.
- **Older chats:** Select **Show older chats** at the bottom of the
  list.
- **Archived chats:** Open the list's options menu (⋯) and choose **Show
  archived**. Select a chat's menu and choose **Restore** to bring it back.
- **Automated chats:** Chats that an automation started, such as checks or
  scheduled work, are hidden by default. Choose **Show automated chats** to see
  them.
- **Other workspaces:** Chats you took part in inside your other workspaces are
  listed with your chats.

Each chat's menu also has these actions:

- **Rename**, or **Regenerate title** to have Tedix write a new one for a
  workspace chat.
- **Pin** or **Unpin** to keep a chat at the top.
- **Copy link** to copy a link that opens that chat.
- **Save as repeatable task…** (owners and admins) to turn a finished chat into
  [a task teammates run with other values](./skills-page.md#save-a-finished-chat-as-a-repeatable-task).
- **Download as Markdown** to save a copy of all the messages in the chat, with
  who wrote each one. Files are listed by name.
- **Move to…** to move a workspace chat to another workspace you can use. In
  a private workspace that only you can open, you can also ask the agent to move
  this chat or another one. It shows a card, and the chat moves when you confirm.
- **Archive** to hide a chat without deleting it.
- **Delete** to remove a chat and its messages. This cannot be undone. Files
  saved in a workspace stay there.

Home's main conversation cannot be deleted or archived.

To act on several chats at once, choose **Select** in a chat's menu, then select
the others.

Workspace chats also have actions that change only your own view. They follow
you to your other devices:

- **Snooze…** hides a chat until a time you pick. It comes back then, or
  sooner when there is a new message, a reply, an error or a request waiting
  for a decision. Choose **Wake chat** under **Snoozed** to bring it back
  yourself.
- **Settle** moves a finished chat under **Settled**. Search still finds it, and
  new activity brings it back.
- **Mark unread** puts a dot on a chat until you open it again.

You can also put chats into your own folders:

- Choose **Add to folder…** in a chat's menu, then pick a folder or name a new
  one. With a mouse you can drag a chat onto a folder, and out of it again.
- Until you have a folder, **New folder** is above your chats. After that, it is
  under **Chat list options**.
- Select a folder's name to fold it. Its menu has **Rename**, **Move up**,
  **Move down** and **Remove folder**. You can also drag the name, or press
  Alt+Up or Alt+Down on it.

Folders are yours alone. They follow you to your other devices and do not change
who can open a chat. Removing a folder keeps its chats. In a private workspace
that only you can open, you can ask the agent to do all of this for you.

After you settle, snooze, archive or unpin a chat, **Undo** is offered for five
seconds.

## Hand part of a chat to a teammate

Open **Chat actions** (the three dots) in a private chat and choose **Share
with teammate…**. Tick the messages to share, give the name or email of one
person in your organization, and choose **Share**.

Only the ticked messages are shared. They are saved as a document in your
private workspace and shared with that one person. Attached files, tool results
and images are left out, and links to things in Tedix lose their address. Text
you quoted from a source is shared as written, so read it first. A chat that has
read one of your personal accounts cannot be shared.

Your teammate finds the handoff under **Shared with you** and in their Inbox.
**Continue in my chat** starts a new chat of their own with the handoff quoted
and not yet sent.

To take it back, choose **Take it back** right after sharing, or later open the
document and remove the person under **Share**. What they already copied into
their own chat stays there.

## Share a chat with a guest

Open **Chat actions** (the three dots) and choose **Share with guest…**, then
**Create link** and copy it. Send it to one person. The link works in one
browser for 24 hours and needs no account.

The guest sees the messages, the replies as they arrive and the names of the
steps taken. Share only chats you are happy for them to read.

What they send waits above your message box. **Send** runs it as your own
message, so read it first. **Dismiss** drops it. **Stop sharing** in the same
menu ends the link at once, and so does archiving the chat.

A chat that has read one of your personal accounts cannot be shared, and a
shared chat closes to the guest if it reads one later. The organization owner
can turn guest links off under **Guest links** in organization settings.

## Pop a chat out into its own window

In the desktop app, choose **Pop out into window** from **Chat actions**. The
chat opens in its own window. To return it, choose **Bring back to the
main window** in either window, or close the chat's window. The button in the
chat's window also opens the main window if you closed it. Text you have not
sent comes back with it. Under **Try on this Mac**, a chat's window closes when
you change the folder, open **Options** or close the workspace; unsent text stays
in the chat.

## Related guides

- [Answer what needs you](./needs-you.md) for approvals and questions that
  wait in Work.
- [Add and manage tedis on the Team page](./team.md) for setting up tedis.
- [What an agent may do and who approves](./workers-and-governance.md) for
  permissions.
- [Look up Tedix terms](./concepts.md) for the words used here.
