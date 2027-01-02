---
sidebar:
  order: 17
title: "Let tedis use your Mac"
topic: "Guide"
resource_type: guide
description: "See what a tedi can read and change on your Mac, pause or limit remote requests, find the local record of what it ran, and know which rules apply."
summary: "What tedis can do on a linked Mac, how to pause remote requests, where to see them, and the approvals that apply"
read_when:
  - Deciding whether a tedi may read or edit files on your Mac
  - Pausing remote requests, or turning file changes and commands on or off
  - Checking what a tedi ran on your Mac
  - Letting a tedi keep a live terminal open on your Mac
visibility: public
---

# Let tedis use your Mac

A **tedi** is a Tedix assistant that does tasks for your organization. Sometimes
a tedi needs to look at code or files that live on your Mac. When it does, it
sends your Mac a **remote request**, such as “read this file”. Each Mac you
link to Tedix answers the requests sent to it.

This guide covers what a tedi can ask your Mac to do, how to pause its
requests, where to see what it did, and which rules still apply.

## What a tedi can do on your Mac

Remote requests have two levels.

**Reading** is on whenever your Mac accepts remote requests from your
organization. It lets a tedi:

- read a file and search code or files;
- read commits, and test runs with their logs;
- see which assigned tasks are running, waiting or failed on the Mac, and why;
- check the Mac's load, free memory and disk space, and how much of it Tedix
  uses;
- wake the Mac to check one task.

Repository reads use the Git checkout the runner keeps for your organization.
A file elsewhere under your home folder can be read only when file changes and
commands are on (see below).

**File changes and commands** are off until you switch them on for that Mac,
and your organization must allow them too. They let a tedi:

- open and close a work folder for a task;
- write or edit a file, and push a branch from its work folder;
- run a command, read its output and stop it;
- free disk space that Tedix used, with approval;
- ask for a second opinion, on a Mac with Claude Code signed in to a
  subscription. See [Ask for a second opinion](#ask-for-a-second-opinion);
- keep a terminal open between messages. See
  [Let a tedi keep a terminal open](#let-a-tedi-keep-a-terminal-open).

`tedix machines list` shows the exact tools each Mac accepts.

When file changes and commands are on, a tedi can also list folders and read
images and other files under your home folder, such
as `~/Downloads`. It may do this in a chat with a signed-in person, or with a
permission from you. Paths outside your home folder, such as `/etc`, are refused.

Commands run as you, with the rights your Mac account has, so a command can
reach anything your account can reach. They start in your home folder unless
the tedi is given a work folder or an approved folder. Tedix refuses the
actions listed below even when file changes and commands are on; this is a short list of
refusals, not a sandbox.

### What a tedi is never allowed to do on your Mac

- Run `sudo`.
- Run `git push` directly. Pushes go through the repository's own push command.
- Sign in or out of a tool such as `tedix`, `gh`, `wrangler`, `npm`, `codex` or
  `claude`. Signing in stays with you.
- Read or change the settings and credentials Tedix uses on this Mac.
- Read or change credential files and stores, such as `~/.ssh`, `~/.aws`,
  `~/.gnupg`, `~/.netrc`, `.env` files, the GitHub CLI config and the macOS
  Keychain.

## Link your Mac, or revoke a link

In the Tedix Desktop app, sign in, open **Settings → This Mac**, and choose
**Link this Mac**. Tedix records the Mac as a device of your organization,
with who linked it and when. From then on only that Mac, with the key Tedix
gave it at linking, can answer requests sent to it.

Each linked Mac is its own device. If another linked Mac already uses the same
name, the new one gets a number, such as **Studio (2)**, so requests always reach
the Mac they were meant for.

Linked Macs appear in Tedix OS under **Computers → Linked Macs**. The person
who linked a Mac, or an owner or admin, can choose **Revoke**. Tedix then
removes the Mac from the list and sends it no more requests until someone links
it again from the Desktop app on that Mac.

## Control Mac in Tedix Desktop

Control Mac is in testing. It is part of Tedix for Mac and of Tedix Nightly.
macOS treats the two as separate apps: each asks for its own permissions and
keeps its own settings. Each has its own shortcut, so both can be open:
**Option + Shift + Space** in Tedix and **Control + Option + Shift + Space**
in Tedix Nightly. The Control Mac panel shows the keys of the copy you are in.

**Tedix Nightly and Tedix Local Build act on your own requests without asking
for confirmation.** This includes sending messages, saving files and deleting
items. Watch the screen and use **Stop** to interrupt a task. On the stable
release, you can review tasks and sensitive steps even with **Auto-approve
routine actions** on.

A task that a tedi or another program asked for asks first in every release.
Choose **Run request** to start it. You then approve the task for its window,
and again for a step that Tedix marks as sensitive, such as Return where it can
send or a button that deletes.

Control Mac refuses a typed question about a shared
window while another window of the same app is in front. If the screen changes
while it decides, a proposal can describe what was there before, so read each
proposal before you allow it.

Open **Control Mac** in the sidebar or press **Option + Shift + Space**
(in Tedix Nightly, add Control).
Choose **Start voice** or type a task. **Settings** saves your model, Azure
resource and teaching preference on this Mac. Stop ends sharing. In a live
voice session, saying “Stop” on its own, followed by a short pause, ends it too.
“Stop” or “cancel” typed on its own in the correction box
(**Option + Shift + Return**) does the same. “Never mind” or “wait” typed there
drops the task and a watch: a voice session keeps listening, and a typed task
ends. Longer text, such as “Type stop”, is still a request.
Mute leaves video on.

Control Mac shares one display. With several, it takes the one your front window
is on, and **Settings** lets you choose another, which it remembers. It moves to
the display it shares. To share less, choose a window from the same list for this
session and select **Done**. Keep that window visible, on any display.

Pictures of a display leave out the Control Mac panel, its markers and your
drawing. Other apps' screenshots and screen sharing can leave them out too.

To share the display but not everything on it, open **Settings** and choose an
app or a window under **Keep out of the picture**. Its place is black in every
picture, also when you move it, and Control Mac shows what is hidden. Hidden
apps stay hidden in later sessions until you remove them. A hidden window counts
for this session only, and new windows of its app stay hidden too. If macOS
cannot leave them out, nothing is shared.

Allow Screen Recording, Microphone for voice, and Accessibility for control
(**Device Control and Data Access** on macOS 27).
macOS asks for Screen Recording only once. If you refused it, choose **Open
System Settings** in Control Mac, allow it there, then reopen Tedix.
With Input Monitoring available, moving the mouse or typing during a task
interrupts it. You can always stop with **Option + Shift + Space**.
If something moves while Control Mac decides, it follows it and clicks where it is
then.

It can also hold things: "shift and click the last photo", "press and hold the
record button for three seconds" or "hold the right arrow key". It lets go after
at most ten seconds, and at once when you stop it, move the mouse or close Tedix.

A task can move between two windows, such as a form in Safari and a note in
TextEdit. If a window does not come to the front, Control Mac tries once more
and then stops and asks you to bring it forward. Where it does not ask before a
save, a task whose last step is to type into a document and save it ends right
after the save. If a sheet asks where to save, it looks again first.

Before it types text it read on screen, Control Mac compares it with what the
source window says. It reads only windows the task already had in front and the
front window of an app you name. If the text is close to the source but not the
same, such as a number with one digit too many, it reads again and stops without
typing if it still differs. If you name another app and the text cannot be found
there, it types it but does not say the task is done: check it yourself. A field
marked as private is checked the same way. The check reads the source windows,
never the field it types into.

When Control Mac takes text over from something already written, in whatever
language you ask, it types only text it can read exactly in the source. Otherwise
it reads again once and then stops without typing. It can read the other app you
name and other windows the task has already had in front, not the window it is
typing into. To copy within one window, it has to copy and paste instead, or it
stops. Replies, summaries and other text it writes itself are not held this way.
The planning model decides which of the two a text is, so still check text that
matters.

Copied text has to be the whole value in the source. `AB-12` is not enough when
the source says `AB-12-9`, `report` when it says `report.pdf`, or `481` when it
says `Balance - 481`. Words in your request, such as “copy”, do not stand in for
the source. To take only part of a longer value, select that part, then copy and
paste it. Some cases stay unclear from text alone: two words separated by a
space, a sign or unit written apart from its number in another way, such as
`(481)` or `481 %`, and a minus sign that starts a line, which is read as a list
mark.

When you stop sharing, or a typed task ends, Control Mac lists what the last
task did: what you asked, each step that went through, how long it took, and the
result it read on the screen. If the task stopped early, the list says why and
names the last step that worked. Text typed into a field whose name marks it as
private, such as a password, token or security code field, is left out. The list
stays in memory with the recap, and **Open draft in Tedi chat** puts it in a chat
draft that you send yourself. A task that another program asked for closes
without a list.

**Recent requests** shows the last five tasks that finished, so you can run one
again. **Run again** starts it like a typed task with **Run text**: it shares
the screen and asks for the same approvals and macOS permissions. **Edit** puts
it in the text field and starts nothing. Nothing is ever repeated by itself.
**Clear** empties the list.

The list is a file on this Mac, kept apart for each signed-in Tedix account. It
is not sent to Tedix Cloud. A task that stopped before it finished is not
listed, and neither is a task that typed into a private field or one from
another program. When a task types text into a private field, earlier entries
that contain that text are removed too. A spoken follow-up or a correction that
only makes sense after the request before it is not listed.

Choose **Start voice** to share audio and video with Azure. **Run text**
sends screenshots only. Azure uses your Azure CLI sign-in and the resource
name you enter or set in `TEDIX_AZURE_VOICE_RESOURCE` at launch. Voice can
open Downloads or reveal the newest PDF there immediately on the full display.

To hand over a longer job, say or type “Ask Tedi to …” or “Ask Codex to …” and
name what to work on. “Codex, fix it” starts nothing, and Control Mac says so. When
you are signed in to Tedix Cloud, the job goes to the project you name (“in the
Website project”). Otherwise it goes to the workspace open in Tedix, or to that
workspace's project if it has exactly one. Control Mac says where the job went.
Choose **Open in Tedix** to see it. Codex and other coding apps need a connected
computer that runs them. Ask “What is it doing?” or say “Stop the job” at any
time. The job continues when you close Control Mac. Control Mac tells you about
a job only while the account and organization that handed it over are open.

Before working offline, choose **On This Mac** while connected to the internet
so Tedix can download the local workspace. Do this again after an app update.
Open Ollama or LM Studio. Control Mac needs a model that reads pictures.
It lists your models and picks one if you have not chosen another service.
If you have none,
**Settings** offers one with its size: choose **Download** and keep Control Mac
open until it is ready. This works with Ollama. In LM Studio, download the model
there. On recent versions of macOS, speech is recognized on
your Mac and your words appear while you talk. The language has to be
downloaded once. On other Macs, run whisper.cpp's `whisper-server` with a
downloaded speech model on 127.0.0.1 port 8081. Tedix does not switch to Azure
if a local service fails.

Turn on **Read answers aloud** in **Settings** to hear answers in a voice of
your Mac. Control Mac does not listen while it speaks. Use **Stop** or
**Option + Shift + Space** to end it.

With Tedix Cloud you can turn on **Let it hear this Mac's sound** in
**Settings** and ask about a film, a call or a song while you talk. It is off
until you choose it. A sign shows while Control Mac hears the sound: during a
voice session, for two minutes after each time you speak. If you share one
window, it hears only that app. It does not hear apps you hide. The sound goes
to the same live voice service as your own voice. Tedix does not save the sound.
What is said in a film does not start a task.

Ask “Show me how to export this” or “Where is the search field?” to be shown the
way, in your own language. The model that plans the step decides from your whole
request whether you want to do it yourself. Control Mac then points at one step,
waits until you did it, and points at the next. It does not click or type. The
pointer follows the control when the page scrolls or rearranges. If the control
disappears, the pointer goes away and Control Mac looks again. Say that you did
it or choose **Next step** if it does not notice. Until the last step is done,
anything else you say is also only shown, even when the look at the screen fails.
A request for a named agent posts no job, and a task that a watch was to do waits
for the last step. Words you say before the first answer wait for that answer.
If no answer comes, because it failed or you spoke while Control Mac was still
looking at the screen, your next words are read together with that request.
Control Mac cannot tell whether that request asked to be shown, so a job for a
named agent asked next is not handed over, and nothing on the screen is done
for it. It says so and keeps the request.
Say “never mind” or choose **Stop** first to have something done for you, then
ask again. The model can misread a request: one taken as a task asks for approval as usual. Select **Teach me** in
**Settings** to always be shown, without giving control. Choose **Draw** to sketch
on the display, clear the drawing to interact, then choose **Next step**. After a personal task, edit the summary and choose **Open draft in
Tedi chat**. Choose the recipient and send it yourself.

A local agent can run `tedix -w connect control-mac "Open Calculator" --json`.
A tedi with machine writes enabled can request a task through
`use_machine_mac`. Keep your Mac unlocked. Check the request before choosing
**Run request**. The calling program receives a short result that can include
what the model read. Linked requests also go through Tedix machine records.
Direct voice and text sessions do not add a chat to your tedi.

Control Mac follows the language of your Mac. With German, its bar, its
approval card, its messages, the list of steps and your recent requests are in
German. With any other language they are in English. What you typed and the
model's own answers stay as written. The tour and what a program that sent a
task gets back are in English.

**Allow once** permits one action. **Allow task** lets the model continue
routine edits in that window for up to two minutes. It can misjudge an
action, so watch the screen. Stop if anything looks wrong. Agent requests
expire after two minutes. Check the result before retrying.

For repeated requests keep `tedix -w connect control-mac session` open.
Write one JSON object per line, such as `{"id":"a","task":"Open Calculator"}`.
Read progress lines and a final result or error. Send `{"id":"a","cancel":true}`
to interrupt. Closing input also cancels the current request. Use a new ID
for each task. Each request still needs approval on the Mac.

## Ask a tedi to use the browser or screen on your Mac

In a chat with the tedi, name your linked Mac, the page or app it may use, and
where to save the screenshot. For example: “On my linked Studio Mac, open the
public status page in a browser, tell me whether it says Operational, and save
a screenshot in the Status workspace.”

The Mac must be online with file changes and commands turned on, and a local
agent route must be configured for `browser` or `computer-use`, as appropriate. The agent
needs permission to upload to the chosen workspace, and the tedi needs access
to read it. Use a workspace appropriate for what the screenshot contains.
Sign-in, MFA and consent stay with you.

The agent records its answer on the task and attaches the screenshot, and the
tedi reports back in the chat.

## Sign in to a site in a browser tab

In a tab you opened in the Tedix Desktop app, sign in with your password, a
code or a link, as in any browser. A tab with saved sign-ins keeps you signed
in; a **Private** tab forgets everything when you close it.

- **Saved passwords.** Click the user name field, right-click it and choose
  **AutoFill > Passwords…**. Unlock your Mac's passwords, then pick the entry.
  This fills one field, so do the same in the password field. Tedix does not
  save new passwords; add them in the Passwords app.
- **Passkeys.** Passkeys saved on your Mac or phone, such as those in Apple
  Passwords, do not work in a tab, because Apple allows them only in apps it
  has approved as web browsers. The tab says so when a site asks for one. Sign
  in another way, or choose **Open in system browser**. A sign-in there does not
  carry over to the tab.
- **Security keys.** If a USB security key holds several accounts for a site,
  Tedix asks which one to use. A key that needs a PIN does not work.

A tedi can never use a passkey, a security key or a saved password. While a tedi
uses a tab, every passkey request from the page is refused and AutoFill is off.
Take control to sign in yourself.

### Bring sign-ins from another browser

To open sites already signed in, bring their sign-ins over from Chrome, Safari,
Firefox or another browser on your Mac:

1. In the Tedix Desktop app, open **Settings → This Mac** and choose **Bring
   sign-ins…**.
2. Choose the browser, then **Show sites**.
3. Tick the sites you want, then choose **Bring sites**. Banks, mail and password
   managers are listed separately.
4. Open a site in a tab that is not **Private**. Reload a tab that is already
   open.

Tedix copies the sites' cookies, never saved passwords, and they stay on this
Mac. Signing out of a site in Tedix can sign you out in the other browser too.
To undo it, open the same window and choose **Remove imported sign-ins**.

- **Chrome and similar browsers:** macOS asks for your login password so Tedix
  can read that browser's key in your Keychain. Choose **Allow**.
- **Safari:** macOS asks you to turn on **Full Disk Access** for Tedix. It lets
  Tedix read your files, so you can turn it off afterwards.

## Let a site use your camera, microphone, location or clipboard

When a site in a tab of the Tedix Desktop app wants your camera, microphone or
location, or wants to see what you copied, a row above the page says so. Choose
**Allow** or **Block**. Tedix remembers the answer for that site, so a video call
asks once.

- **See or change an answer.** Click the lock in the address field. A dot on it
  means you answered this site before. Reload the page after a change.
- **Forget all answers.** Choose **Clear cookies** in the **⋯** menu. A
  **Private** tab forgets them when you close it.
- **macOS asks too.** The first time, macOS asks whether Tedix may use the
  camera or the microphone. It does not ask about your location: turn on Tedix
  under **Location Services** in System Settings. When macOS keeps something
  from Tedix, the tab says so and offers **Open System Settings**. This
  permission is for the whole app, so a command that Tedix runs on your Mac can
  then use the device too.
- **Links to other apps.** A meeting or mail link asks each time before the
  other app opens.
- **New tabs.** A window that a page opens becomes a tab beside it. A page that
  opens tabs without your click asks first.

A tedi never answers for you. When a site asks while a tedi uses the tab, the
tedi stops, even if you allowed the site before. It goes on after your answer,
unless you used the page meanwhile. In a shared or signed-in Nightly tab, ask
the tedi in the workspace chat to continue. In a private tab opened by a tedi,
choose **Hand back**. A tab that a page opened for a tedi is yours until you share it.

Some things do not work in a tab, such as notifications from a site and sharing
your screen. The tab says so and offers **Open in system browser**.

## Ask a tedi to open a website

In Tedix Desktop Nightly, open a workspace chat and ask a tedi to open a site.
For example, “Open linkedin.com and read the page.” On your connected Mac, the
tedi opens a visible tab beside the chat with the sign-ins from your **Default**
browser profile. It can open another public HTTPS address in that tab without
asking you to share it. This also works in a shared workspace with computer
access off. Other people in a shared chat can see the tedi's replies.

Choose **Take control** to pause the tedi or **Stop** to close the tab. If a site
needs a password, code or card details, enter them yourself. The tedi still asks
before steps that may send, buy or delete, as described below. The tab closes
after 30 minutes without use, or when you leave the chat.

The Nightly **Default** profile uses public HTTPS only and blocks Tedix pages
and private network addresses. To open a local development site yourself,
choose a **Private** tab.

## Let a tedi use a browser tab you opened

You can share one tab while **computer access** is off. In Tedix Desktop,
open a chat with a tedi, then choose **Browser** from the side panel's plus
menu. Open the site and sign in yourself. Choose **Share tab with (tedi)**
above the page. When you ask the tedi to use the browser with computer access
off, you may also see the same question while the tab is in front.

Check the tedi and the site in the question, then choose:

- **Allow once** shares this tab until 30 minutes pass without use.
- **Remember for this workspace** skips the question next time you ask the
  tedi in the workspace chat to use the visible tab, or choose **Share tab**.
  It applies to this tedi on this exact site in this workspace with the same
  computer access setting.
  Remove saved choices under **Settings → This Mac → Browser permissions**.
- **Cancel** leaves the tab with you.

Tedix asks each time for banks, payment, mail and password sites and in
**Private** tabs. Older permissions without a workspace need your approval again.

The tedi can read the page, follow links on the same site, scroll, select
options and draft replies. Sharing a tab gives it no access to your terminal
or other tabs. Choose **Stop** or switch chats to end the share.

With computer access on, additional browser tools include dragging, taking
pictures and recording video. Password, code and card fields and pages
embedded from elsewhere are blacked out in pictures and videos.

### What the tedi still asks for

In an agent-opened or shared tab, the tab asks you before a step that may send, post, buy,
book, delete, save a file or give access. The question appears in the bar above
the page and names the tedi, the button and the site, for example **Let Iris
press “Post” on example.com?** Choose **Allow** for this one step, or **Not
now**. The tedi waits. If nobody answers within 90 seconds, the step is not done
and the bar says so.

Tedix looks at the button's words in English, German, Spanish, French, Polish
and Portuguese, at the form it belongs to, and at the key or the place where
something is dropped. It asks when it is unsure, for instance about a button that
has only an icon. It also asks when the page's own script presses such a button
after the tedi's step, and before a form is sent to load a new page. A form that
the page sends to a new tab on its own is not sent. A tedi can ask for a
question, but cannot skip one.

A page can still disguise what a button does. Tedix does not recognize a button
with harmless words, such as **Next**, that sends something with a script and
stays on the same page, nor text that is only a picture. For a site you do not
trust, choose **Allow once** and watch, or take control for the last step.

If a password, code or card field is selected, the tedi stays paused. Finish
using the field, leave it, then ask the tedi in the workspace chat to continue.

A purple pointer shows you where the tedi works. It moves to a button or field
before the tedi clicks or types there, and a ring marks the spot. Only you see
it: the page, the tedi's pictures and its videos leave it out.

Another tedi, or the same tedi in another chat, cannot reach the tab. The Mac
must be linked, with file changes and commands turned on.

- Click or type in the page, use the address bar, or choose **Take control** to
  pause the tedi. Ask it to continue in the workspace chat; its next browser
  step takes control without waiting for **Hand back**.
- **Stop** ends the tedi's access. The tab stays open for you. A remembered
  permission stays saved until you remove it in Settings.
- Access also ends when you open another chat, sign out, close the tab or quit
  Tedix, and after 30 minutes without use. It stays on while the Tedix window
  is hidden.

The tedi stays on the site you shared. If a page wants to open another site, the
bar names it and it is not opened; take control to go there yourself.

The tedi can read the page but not fill in passwords, one-time codes or card
details; it asks you to take control for those. If the page needs a file, the
tedi asks, and your Mac opens a file dialog. Only a file you pick there goes to
the page; the tedi never chooses one.

While a tedi has control it can read recent console messages and request
summaries for the shared site. Taking control clears both lists. Request
summaries omit headers, bodies, query strings and fragments.

Tedix's own pages cannot be shared, so a tedi cannot approve its own requests.

A tedi can download a file from the site you approved, after you choose **Allow**
in the bar. The file always goes to
the **Files** of the chat's workspace, where its members can open it, and shows
the address it came from. The tedi cannot save it to your Mac or open it.
**Stop** also cancels a download that is still running.

A tedi's video is saved in your Downloads folder, and the tedi learns where it
is. While it records, the tab shows a red dot and a **Stop** button. The
recording pauses while you have control and ends when the tedi's access ends.

A new chat can take a tab once you have sent its first message.

## Ask about a page in your browser tab

You can put what you see in a tab into your chat message without giving the
tedi the tab. Choose the speech bubble in the tab's toolbar, or right-click the
page:

- **Ask about this page** adds the page's title, address and readable text.
- **Ask about selection** adds the text you selected.
- **Click an element to ask about** outlines what is under the pointer. Click
  it to add its text, its place in the page and a small picture. The page does
  not get the click. Press Esc to cancel.

Each one appears as a file in the message box, where you can open it to see
exactly what it says, or remove it. It stays on your Mac until you write your
question and press Send; reloading Tedix drops it. A clicked element counts as two
files.

What you typed in fields is left out, unless you selected it in an ordinary
field. Password, code and card fields are always left out and are blacked out in
the picture, as are pages embedded from elsewhere. Keys in the page's address,
such as a sign-in token, are replaced. Other text on the page is included, so
check the file if the page shows something private.

The cloud browser in a chat's side panel has the same menu while you have
control. See [Ask about a page in the cloud browser](chat.md#ask-about-a-page-in-the-cloud-browser).

## Save a file you download in a browser tab

When you download a file in a tab of the Tedix Desktop app, a row above the page
shows its name. Nothing is saved until you choose:

- **Save to workspace Files** puts it in the Files of the workspace you have
  open. Its members can open it there and see the address it came from.
- **Save to Downloads** puts it in the Downloads folder on your Mac. Without an
  open workspace, this is the only choice.

Tedix refuses apps, installers and scripts, also when they carry another name,
and files over 200 MB. It does not look inside archives such as ZIP files, so
check what is in them before you open anything.

## Keep a browser tab beside your chat

In the Tedix Desktop app, each browser tab in the side panel shows the icon of
its site.

When you close the side panel, the tab you were looking at stays over the
messages as a small player. Drag its title to move it, or a corner to resize it.
It stays inside the chat and off the message box. Choose **Open browser in side
panel** to put it back, or **Hide browser** to fold it away. In another chat or on
another page of Tedix it is out of sight, and it returns with its chat. A tab a
tedi opened for the chat does the same.

A new tab suggests addresses you opened before from the address bar, and so does
the address bar as you type. Only tabs that keep your sign-ins add to this list,
never **Private** tabs. The list stays on your Mac. Remove one address with the
**×** beside it, or all of them with **Clear recent addresses** in the **⋯** menu.

## Record a browser tab

In the Tedix Desktop app, open the tab's **⋯** menu and choose **Record this
tab**. A red dot marks the tab while it is recorded. Choose **● Stop** next to the
address, or **Stop recording** in the menu, and the video is saved in your
Downloads folder.

The video has no sound and shows the page as you see it, without the toolbar.
Unlike a tedi's recording, nothing is blacked out. It continues when you go to
another site, and ends when you close the tab or quit Tedix, and after 30 minutes.

## Check a site you are building

A browser tab you open in the Tedix Desktop app also has tools for developing a
site. Type `localhost:3000` or another port in the address bar to open a server
on your Mac. `localhost`, `127.0.0.1` and `[::1]` work without HTTPS; every
other address needs it.

The **⋯** menu in the tab has the rest:

- **Hard reload** loads the page again without the cache.
- **Toggle DevTools** opens or closes Chromium's developer tools in their own
  window.
- **Show device toolbar** shows the page at a phone or tablet size. Choose the
  device by its name and turn it with **Rotate**. It changes the page's size, not
  the browser name the site sees, and a click stays a mouse click.
- **Appearance** shows the page in light or dark mode, or as your Mac is set.
- **Clear cookies** and **Clear cache** apply to every tab with the same sign-ins.

DevTools, device sizes and addresses on your Mac are for you only. A tedi cannot
use them, and a tab a tedi opened does not have them. Sharing a tab closes
DevTools and the device toolbar, and both stay off until you choose **Stop**. A
page on your Mac cannot be shared.

## Allow or pause remote requests

You can turn off file changes and commands in two places. Either one is enough
to stop them.

**On one Mac.** In the Tedix Desktop app on that Mac, open **Settings → This
Mac**, expand **Advanced**, and find **Task details**. Turn **Let tedis edit
files and run commands** on or off. When it is off, tedis can only read. This
setting applies to that Mac only.

**For your whole organization.** In Tedix OS, open **Settings → Routing**, find
**Connected computers** and turn off **Allow file changes and commands**. When
it is off, file changes and commands are blocked on every connected Mac, whatever
each Mac's own setting says. Only people who can change these settings, such as
admins with settings permission, can use this switch. When it is on, each
Mac uses its own setting.

Tedis can still read while your Mac accepts requests from your organization.
To stop all remote requests on a Mac, open **Settings → This Mac** in the
Tedix Desktop app and choose **Pause remote requests**, or choose it from the
menu bar icon. While they are paused, the Mac rejects each new request at once
with a note that you paused them. Choose **Resume
remote requests** to allow them again. The app writes
`~/.tedix/machine-tools/paused.json` while remote requests are paused.
To stop assigned work separately, choose **Pause Work on This Mac** in the Tedix menu bar. Tasks run
only while Tedix is open. For more about a Mac's agents, see
[Computers and shared limits](./computers.md).

## See what a tedi did on your Mac

There are two records. They share a **call ID**, so you can match them.

**On the Mac: `~/.tedix/machine-tools/audit.jsonl`.** Each line is one call the
Mac answered, with:

- `callId`: the call ID shown by `tedix machines calls`;
- `tool`: the tool name, for example `run_command`;
- `inputSha256`: a hash of the input. The input itself is not written here; it
  stays in Tedix;
- `write`: whether the tool can change files or run commands;
- `requestedBy`: who asked for the call, a tedi or a member, by ID;
- `ok` and `error`: whether it worked, and why not;
- `startedAt` and `durationMs`: when it started and how long it took.

The file is created when the first call is answered. When it grows past 2 MB,
it is renamed to `audit.jsonl.1` and a new file starts. Only one older copy is
kept. You can read the file with any text editor or with `tail`.

**In the Tedix Desktop app: Settings → This Mac → Remote requests.** It lists the
requests this Mac answered most recently, from the same file, with who asked and
whether each one worked. Requests that wait for your approval are listed
there too; choose **Review** to approve or decline one.

**In Tedix: `tedix machines calls`.** From a terminal, run:

```
tedix machines calls [machine] [--limit <n>] [--cursor <at>,<id>] [--json]
tedix machines call <call-id> [--json]
```

`calls` lists the most recent calls for your organization's machines from the
last 24 hours, reads included, with each call's status and the command, path or
text it carried. `--limit` takes 1 to 100. When a page is full, `calls` prints
a `next: --cursor <at>,<id>` line; pass that value as `--cursor` to continue
from there.
`call` shows one call's result and error. Listing needs an owner or admin
login. Reading a single call is limited to the person who queued it and
organization admins.

To see which computers report in and which tools each one accepts, run
`tedix machines list`. Use `-w <profile>` or your usual workspace selector if
you have more than one profile.

For the organization-wide record of who did what, see
[Review the audit log](./audit-log.md).

## Approvals and rules that apply

- **Your switches come first.** File changes and commands need the Mac's own
  switch and the organization's switch to be on. Turning either one off stops
  them at once.
- **A change asked for in a tedi chat waits for the Mac's owner.** When a tedi
  asks to change a file or run a command during a Tedix OS Home chat, the
  request appears in Work approvals with **Review request**, and the Desktop app shows a
  notification, **Review a request to change this Mac**. Only the computer's owner can
  approve it. Nothing runs until they do. Check this on your own Mac before you
  rely on it, because this approval path has not been confirmed in a live
  check yet.
- **A permission lets one tedi skip the wait for one kind of request.** Under
  **Computer permissions**, in the Desktop app's This Mac settings (Advanced) or on a
  tedi's page in Tedix OS, the Mac's owner can let one tedi use one tool on
  that Mac for 2 hours (the default), 8 hours, 24 hours, 7 days or 30 days. For
  commands, name the command: `git status`
  allows only that command, and `git status:*` also allows arguments, such as
  `git status --short`. A command that chains or redirects, such as
  `git status; rm -rf ~`, is never covered by one permission. Any other request still
  needs a chat with you or your approval. The permission ends on its own, or when
  you select **Revoke**. Organization owners and admins can see and revoke
  every permission.
- **Allowed checks can run together.** A tedi may join allowed commands with
  `&&`, `;` or a line break, such as
  `cd ~/.tedix/dispatchers/<lane>/repo && pwd && git status --short`. The
  whole command runs without a card only when a permission covers each part. If one
  part is not allowed, or any part pipes, redirects, substitutes, quotes or
  starts with a setting such as `TEDIX_AGENT_SESSION=…`, the whole command
  waits for your approval as before. Revoking any one of the permissions stops the
  combined command too. The computer's change record names every permission used.
- **Live terminals need their own permission.** Permission to run commands, to
  make all file changes or to work on assigned tasks does not let a tedi open a
  terminal. Only **Live terminals** does.
- **Refused actions stay refused.** The list above applies even when file
  changes and commands are on. Those actions need you to do them yourself.
- **Tedi approval rules still apply.** A tedi's changes to Work, workspaces and
  apps follow the approval rules your organization has set. See
  [What an agent may do and who approves](./workers-and-governance.md).
- **Signing in is always yours.** A tedi cannot complete a sign-in, consent or
  verification step for you.

### Let a tedi run routine checks without asking

Use this when a tedi, such as your CTO tedi, checks the folders of temporary
runs on your Mac and you do not want an approval card for each check.

1. Open **Computer permissions** in the Desktop app's This Mac settings (Advanced) or
   on the tedi's page in Tedix OS.
2. Choose the computer, the tedi and **Routine inspection**. The profile
   covers four exact commands: `pwd`, `git status --short`, `git rev-parse HEAD`
   and `tedix -w connect work --help`. Uncheck any the tedi doesn't need.
3. Choose how long access lasts, up to 30 days. To limit checks to one
   approved folder, enter its name. Select **Allow**.
4. Open **Review or remove permissions** to remove one check. Select
   **Revoke** beside the profile name to remove the whole assignment.
   Permissions you gave separately keep their own expiry.

For example, `pwd && git status --short` can run when both checks are
selected. The profile does not cover `git push` or a command piped to another
program. To let a tedi edit files instead, choose **Folder development** and
name a folder already approved on the Mac. That profile allows file changes
only; it does not allow commands.

Choose **Scoped development** to let a tedi edit files and run the selected
checks in an approved Git checkout. Every command starts at that checkout's
root. The macOS runner limits file access to the checkout and system tools,
and blocks network access. Runners without checkout isolation refuse the
checks. Git commands that need metadata outside the checkout, as some linked
worktrees do, may fail. Commands outside the assignment still need their own
permission.

### Let a tedi work on its assigned tasks without asking

When you assign a task to a tedi on your Mac, Tedix makes a separate copy of
the project for that task. The **Assigned tasks** switch lets the tedi edit
files, run tests and commit in that copy without an approval card for each
step. It is off until you turn it on, and only the Mac's owner can.

1. Open **Computer permissions** in the Desktop app's This Mac settings (Advanced) or
   on the tedi's page in Tedix OS.
2. Under **Assigned tasks**, choose the tedi or the computer, then turn the
   switch on. It covers that one tedi on that one Mac and turns itself off after
   30 days.
3. Turn it off at any time. The next command is then refused or asks you again,
   unless another permission covers it. A command that is already running
   finishes; to stop it, cancel the task's run. A command that still waits
   behind it on the Mac does not start.

While the switch is on, macOS keeps each command that runs without a card
inside the task's copy:

- It can change only that copy and a temporary folder. Installed packages,
  Git's own files and Git hooks stay read-only.
- It cannot read your home folder, passwords, keychain or other projects.
- It has no network access.
- It can start only basic file tools, Git, Bun and the TypeScript checker.
- It ends when the task's run ends, expires or is cancelled. Tedix also stops
  anything the command left running.

Vite+ tests, formatting and the Tedix repository's own code rules
(`bun run lint:repo`, or one rule with `bun scripts/<name>.ts`) need programs
that this protection refuses. If the project's main branch contains the setup
for it, as the Tedix repository does, they run on a copy of the task's files in
a Docker container instead. The container has no network, passwords or files of
your Mac. Changes to files the task already has come back, so formatting works.
This needs Docker running on the Mac, and the first run takes about five minutes
while packages install.

The code rules give the same result there as in a normal copy of the project.
In both, `scripts/check-package-boundaries.ts`, `scripts/lint-d1.ts` and
`scripts/lint-public-quality.ts` read only files that Git tracks, so the tedi
runs `git add` on a new file first. `bun run lint:repo` says how many new files
they left out. The container has the packages of the main branch,
so a package that the task adds is missing there.

The plain `node` command runs with Bun inside the task's copy without asking
you. Everything else still asks you: a Node.js program named by its path,
`npm`, `npx`, Python, Perl, Ruby, `git push`, installing packages, compiled
programs and any command that needs the network. Tests that need one of these
do too. A command you approve on a card runs outside these
limits, with your normal rights, so read it first. The card closes by itself
when the task's run ends, and a command approved too late does not run.

Other permissions do not widen this. While the switch is on and the tedi has a
task running on this Mac:

- The tedi's other permissions on this Mac do not count, however broad they
  are. With permission for `cat:*`, for example, `cat` still cannot read your home
  folder from the task's copy.
- A command or file change outside the task's copy asks you each time, also in
  a Home chat with the same tedi. An earlier **Keep allowing this** does
  not count, and the card offers only **Approve once**. Where no card can
  be shown, the call is refused.
- Reading files in your home folder and opening or closing another work folder
  are refused.
- The tedi can still read and stop commands it started, and read and close
  terminals it opened, including those from before the task. Reading the
  repository, CI results and the state of the runners works as usual.
- When you ask the tedi for something in a workspace chat, that chat's own
  approvals apply, except in the task's copy, where only the commands above run.

When the task's run ends, or when you turn the switch off, your other permissions
work as before. Permissions on another Mac are not affected.

Publishing, production changes and spending keep their own approvals, and Tedix
never publishes these commits by itself. If the task runs again later, the tedi
continues in the same copy, with its commits and unfinished files. When another
agent takes the task over, it gets a fresh copy, and its instructions name the
Git ref that holds the tedi's work. These limits decide what a command can
reach, not whether the tedi's work is right, so review its commits as usual.

Every command and changed file appears in the log of the task's run. If the log
cannot be written, nothing runs.

## Ask for a second opinion

Ask a tedi to have a plan reviewed, for example how long to keep data before
deleting it. It uses `run_review`: Claude Code on your Mac answers one question
about the material the tedi sends. It has no tools, so it cannot read your
files, run commands or change anything, and the material may describe deleting
or publishing. The answer, or why there is none, comes back in the same chat
without another message from you.

A review uses your Claude plan. It is offered only while file changes and
commands are on, and a tedi can ask for one in a chat with a signed-in person
or with a permission from you. It needs no approval card. Commands are
unchanged: a command that asks to delete data is still refused.

## Let a tedi keep a terminal open

With `run_command`, each command starts fresh and ends. Some work needs a
terminal that stays open: a setup program that asks questions, a Python session
that remembers what you loaded, or a server you want to watch. A tedi can open a
**live terminal** on your Mac, type into it, and come back to it in a later
message. The terminal keeps running when the Tedix runner on your Mac restarts
or updates. It ends when the Mac restarts.

Live terminals work on Macs only. Computers with Linux or Windows do not offer
them.

### Allow it

A tedi needs your permission to open a terminal and to type into it. You can
give it in two ways:

- **Each time.** In a Home chat, you get an approval card when the tedi wants to
  open a terminal, and one for what it wants to type. If you choose to allow
  typing for the rest of the chat, that covers the one terminal on the card and
  no other. In a workspace chat, opening a terminal follows the chat's approval
  mode.
- **For a while.** Open **Computer permissions**, choose the Mac and the tedi, pick
  **Live terminals** and how long it lasts. The tedi can then open terminals
  without a card, also in a workspace chat. You can limit the permission to terminals
  that start in one approved folder; opening one anywhere else still asks.

In a Home chat or a run without a person, the permission also covers typing. A
workspace chat is stricter, with or without the permission:

- everything the tedi types asks you first, also when the chat is set to
  **Auto**;
- opening a terminal with a command that can delete data, such as
  `rm -rf build`, asks you first;
- a chat set to **Read only** opens no terminal.

While **Assigned tasks** is on and the tedi has a task running on this Mac, the
permission does not count, as described above.

Reading and closing a terminal never needs a card, because nothing is typed.

A terminal belongs to the tedi or person who opened it. No other tedi or person
can read it, type into it or close it. If a tedi opened it for you in a
workspace chat, the tedi can use it only when you ask.

### What a tedi can type

The same [refusals](#what-a-tedi-is-never-allowed-to-do-on-your-mac) apply to
every line as to a command, for example `sudo` and credential files. A tedi
types whole lines, and Enter is pressed after each one. It can also press Ctrl-C
to interrupt and Ctrl-D to end input. Tab, arrow keys, history shortcuts such as
`!!` and lines that end in a backslash are refused, so you always see the full
text of what will run.

What a line does depends on the program that reads it. The refusals check the
text; they cannot know what every program will do with it. As with commands,
this is a list of refusals and not a sandbox: give **Live terminals** only to a
tedi you would let run any command. A folder limit decides where a terminal
starts, not which files its programs can reach. Terminals cannot be opened in
the separate copy Tedix makes for an assigned task.

Do not ask a tedi to type a password. What it types is stored with the call.

### Limits and clean-up

- Each tedi or person can have 3 terminals open on a Mac, and a Mac can have 8 in
  total.
- A terminal closes after 2 hours without use, and always after 24 hours.
- The Mac keeps the last 4 MiB of a terminal's output. When a tedi asks for
  older output, the answer says how much is gone.
- **Revoking a Live terminals permission closes every terminal that tedi has open on
  that Mac** within about a minute, including those you allowed with an approval
  card and those another permission would still cover. Terminals of other tedis and
  people stay open. If you approve a new terminal afterwards, it stays open.
- When a permission runs out by itself, only the terminals opened under it close.
  Those you allowed with a card stay open.
- Tedix also closes a tedi's terminals when the tedi is retired or the Mac gets
  another owner. A person's terminals close when that person leaves the
  organization. Turning off file changes and commands, on the Mac or for the organization,
  closes all of them.
- Closing happens while Tedix is running on the Mac. If Tedix is not running,
  nobody can use the terminals, and each one still ends after 24 hours.
- Choosing **Pause remote requests** stops tedis from using terminals but leaves
  the programs in them running. The 2-hour limit still counts.

When Tedix restarts on the Mac, for example after an update, a new call waits up
to a minute for it to come back. If it takes longer, the tedi is told that
nothing was run and to try again.

If the Mac loses its connection while a tedi is typing, Tedix reports that it is
**unknown whether this was typed**. It never types the text a second time by
itself. The tedi reads the terminal first to see what happened.

Every open, write, read and close is a call like any other, so you find them in
[the same two records](#see-what-a-tedi-did-on-your-mac).

## Related

- [Desktop app (beta)](./desktop-app.md): install the Mac app and sign in.
- [Computers and shared limits](./computers.md): see your Macs and their agents.
- [Agent guide: local runner](./agent-guide.md#local-runner): developer
  reference for `tedix runner serve`.
- [Telemetry and network contact](./telemetry.md): what your Mac sends to Tedix.
