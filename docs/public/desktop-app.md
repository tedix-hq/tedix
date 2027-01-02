---
sidebar:
  order: 15
title: "Desktop app (beta)"
topic: "Getting started"
resource_type: tutorial
description: "Try a task in a folder on your Mac without an account, or sign in to work with your team."
summary: "Download and set up the Tedix app for Mac"
read_when:
  - Installing Tedix on a Mac
  - Connecting Claude Code, Codex, Devin or OpenCode to Tedix
  - Running a first task on a new Mac, or finding out why it still waits
visibility: public
---

# Desktop app (beta)

Try Tedix in a folder on your Mac without a Tedix account, a terminal or
an AI subscription. If your team uses Tedix Cloud, you can also
[sign in and connect your apps](#use-tedix-cloud).

## Download

- [Download for Mac with Apple chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-arm64.dmg)
- [Download for Mac with Intel chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-x64.dmg)

Not sure which one? Open the Apple menu, choose **About This Mac**, and look
at **Chip**.

Desktop 0.1.105 and later are signed with Apple Developer ID and notarized.
If this Mac only allows App Store apps, your administrator can tell you how
to install software from identified developers.

The oldest supported version is 0.1.121. An older app that opens your team's
Tedix asks you to install the current one; installing it deletes none of your
files.

## Set it up

1. Open the downloaded disk image. In **Tedix Installer**, drag **Tedix** onto **Applications**, wait for the copy to finish, then eject the disk image.
2. Open **Tedix** from Applications. If macOS shows its standard first-open
   confirmation for an app downloaded from the internet, choose **Open**.
3. Choose **Try on this Mac** to work in a folder, or **Sign in to Tedix
   Cloud** to [use Tedix Cloud](#use-tedix-cloud).

## Work on a folder on this Mac

1. Choose **Try on this Mac**. The folder picker opens. For a first try,
   create an empty folder called **Supplier review**, select it and click
   **Use folder**. Choose **Cancel** to go back. Stay connected to the
   internet the first time you open a local workspace after installing or
   updating Tedix. It downloads the files it needs, which can take a few
   minutes. You need no account, AI app or API key.
2. In the **Tasks** app, enter “Check the delivery date before we order again.”
   Under **Who should do this task?**, choose **Me**, then **Post task**.
3. Your task is ready under the form. Choose **Mark done** when you finish it.
   If you choose **Change folder** and open the same folder again, your task
   and its status are still there. Choosing **Me** keeps the task for you,
   even if an agent is available.

### Try an agent

Enter a second task using these sample facts.

> We ordered 12 boxes and received 9. How many are missing? Draft a one-line
> question for the supplier. Use only these numbers. Do not send anything
> or change files.

Check **Who should do this task?** before you post. Tedix saves the workspace and tasks on
your Mac. What the agent can read and where it sends data depends on your
choice.

- **Tedi** works in a chat of the folder's workspace, with the model that
  answers chats there. It can read and change the folder's text files, and
  asks before a change unless you chose **Auto**. The task and a Mac
  notification tell you when it waits for you. If you say no and nothing was
  changed, the task waits until you choose **Start again**. It does one task at
  a time.
- **A model on this Mac** gets the task, folder name and up to 100 visible
  names from the top of the folder when available. It cannot open the files.
  Start a chat model in Ollama, LM Studio or another compatible local server
  and reopen the folder if the model is missing. If you have none yet, get
  [Ollama](https://ollama.com) and its model `qwen3:4b-instruct`. In a
  chat it can also read your files, and Tedi can use it for tasks. See
  [how much memory a model needs](#keep-ollama-from-filling-your-macs-memory).
- **Anthropic API key** or **OpenAI API key** sends the same information to
  the provider, which may charge for the request. Tedix looks for keys
  already set up on this Mac. Never put a key in the task.
- **Claude Code**, **Codex** and **OpenCode** can read and edit files in
  the folder. They use your existing setup and may send the task and file
  contents to their model provider. None of them can change files outside the
  folder, except that Codex may write temporary files. Codex can also read
  other files on this Mac; Claude Code and OpenCode cannot. Only Codex runs
  commands. They have no internet, so Codex cannot install packages, for
  example. The task then says why.

Choose an available agent or model, then **Post task**. Check the task and
your choice again before you select **Accept task**. Keep the folder open.
Read the answer under **Latest run**. It should say three boxes are missing
and include a question about them. Check the numbers even if the run says
**Succeeded**.

To add something while the task runs, open the task and use **Send a
follow-up**. The agent reads it when it finishes its current answer. Tedi
reads it in the same chat. For a finished task, choose **Make a follow-up
task**: the agent then also gets the earlier task and its answer.

If you only see **Me**, you can still keep a list of tasks here. Open and
sign in to a supported agent app or start a local model, then reopen the
folder to see the new choices.

### Ask about the files in a chat

A chat in the folder's workspace can list, search, read and change the text
files in that folder. It also reads PDFs and Word files. A line under
the message box names the folder. For example, ask “Which orders are missing
boxes?” or “Add today's delivery to notes.md”.

- **Changes ask first.** The card shows the lines before and after. To let
  changes happen without asking, choose **Auto** with the approval mode button
  beside the model in the message box.
- **Undo a change** on its card, or choose **Open** or **Show in Finder** to
  look at the file. Undo leaves the file alone if it changed again since. The
  last 100 changes can be undone.
- **Pictures and scanned PDFs** need a model that can look at pictures, such as
  `qwen3-vl` in Ollama. With another model the chat says that it cannot see
  them. A scan is read one page at a time.
- **Files named `.env`** can hold passwords, so a chat asks each time before it
  reads one. They are left out of searches.
- **Large folders:** `.git`, `node_modules` and what `.gitignore` names are left
  out, and the chat is told when a list was cut.

- **Some models can only chat.** They cannot read files or do tasks. **Options →
  Advanced** marks them “chat only”. In our tests `qwen3:4b-instruct` was both
  quick and reliable. Smaller models such as `llama3.2:3b` often made mistakes,
  even without that mark.

A chat cannot leave the folder, delete or rename a file, or run a program. With
a model on this Mac, the files stay on this Mac. If you connected Cloudflare,
what the chat reads goes there.

### Other ways to use the folder

- **Chat on this Mac** opens Chat in Tedix OS. In **Options**, open
  **Advanced** to choose a local model or change the server ports, then select
  **Open Chat**.
- In **AI options for this Mac** on the welcome screen, choose **Connect**
  next to **Claude Code** to give
  your own Claude Code sessions access to local workspace tools, including
  tools that can change files. Keep Tedix open and start a new Claude Code
  session to use the connection. Choose **Remove** on the same screen to
  remove it.
- **Connect Cloudflare**, under **Options → Advanced**, enables chat inside the
  local workspace. Sign in to
  Cloudflare, pick an account with Workers AI access, and enter your AI
  Gateway name if you use one. Cloudflare may charge that account for chat
  requests. Prompts and content used for the reply go to Cloudflare.

The local workspace keeps its data on this Mac. The workspace download
includes the database, so you do not need Docker. If you used the local
workspace in an earlier version, its data moves to that database the first
time you open it.
The old files stay where they are.

Choose **Sign in or change setup** or close the window to return to sign-in.

### Keep Ollama from filling your Mac's memory

A model needs memory for itself and for its context: the text it can keep in
view at once. For chats and folder tasks, Tedix asks Ollama for a context of
16,384 tokens, or 32,768 when a chat gets long. With 32,768 tokens,
`qwen3:4b-instruct` needs about 7 GB. Settings in Ollama do not change this.
If a chat no longer fits, the reply says so; start a new chat.

Tedix Desktop warns you in **Options**, in **AI options for this Mac** and in
the bar above the local workspace when Ollama's models use, or can use, more
than half of this Mac's memory. The figure for a model that is not running is
an estimate. For some models, such as Gemma, Tedix can only tell once the
model is running. It does not check LM Studio or other servers. In those apps,
give the model a context of at least 16,384 tokens; with less, it may not see
the whole chat.

Other apps that use Ollama, such as coding agents, get the context length set
in Ollama. If you set none, a Mac with 64 GB or more gets the largest one,
262,144 tokens, and even a small model can then take most of the memory. To
see what a running model takes, run `ollama ps` and read **SIZE** and
**CONTEXT**. To limit it, open **Settings** in the Ollama app and move
**Context length** to a smaller value, or start Ollama in a terminal with a
limit:

```bash
OLLAMA_CONTEXT_LENGTH=24576 ollama serve
```

A coding agent needs at least 16,384 tokens.

## Use Tedix Cloud

[Tedix Cloud is available by invitation](./release-status.md). Choose
**Sign in**, finish in your browser and return to Tedix. The app can reuse
an existing Tedix CLI sign-in on this Mac.

Choose **Use Claude Code**, **Use Codex** or another app. Choose **Continue** to skip this step.
See [Run your first task on a Mac](#run-your-first-task-on-a-mac) for what happens next.
Installed apps appear first. Choose **Get** to download a missing app.
If you install or open an app now, Tedix checks again when you return.

If something stops working, choose **Check this Mac** in the menu bar menu,
the Tedix menu or **Settings → This Mac**. Tedix checks its command-line tool,
your sign-in, each app's connection and plugin, session reporting, tasks
and your project folder, then names the first thing to fix with a button
that fixes it.

An exclamation mark next to the Tedix icon in the menu bar means Tedix needs
you. Point at the icon to see why: sign in again, or this Mac isn’t receiving
work. For work, right-click the icon and choose **Resume Work on This Mac**.
The mark stays off while you have paused work or Tedix is trying again by itself.

You can connect an app later in **Settings → Agents**. To start over with an
app, choose **Remove Tedix** on its row, then **Connect**. Tedix asks first
and switches that app off for tasks. Removing Tedix ends only that install's
Tedix sign-in. Other agents, installs and CLI logins stay signed in. If
removal cannot reach the server, the connection stays so you can try again.
If you installed both the Mac app and a separate coding tool for the same
provider, Tedix uses the Mac app when its coding tool is ready.

- **Codex in ChatGPT and Claude Code.** Settings → Agents has a section for
  each app. Choose **Connect** to install the Tedix plugin supplied with the
  Mac app. For Codex, go to **Settings → Hooks** in ChatGPT and allow Tedix to
  add team instructions and task details to chats. In
  Claude Desktop, open the **Code** tab once. Tedix looks for agents again
  when you come back to it; the round arrow next to **Agents** looks at once.
- **Chat and Cowork in Claude.** Choose **Connect Claude** on the Claude
  (Cowork) row. It opens Claude's own add-connector page with Tedix filled
  in: choose **Add**, then sign in to Tedix when Claude asks. There is
  nothing to copy or paste. If your Claude plan has no custom connectors,
  choose **Save the plugin file** and use **Add → Upload plugin** instead.
  To add team instructions to coding sessions on this Mac, connect
  **Claude Code** too. Once the connector is
  signed in, the row shows **Connected**.
- **Chat in ChatGPT.** The ChatGPT (Chat) row lists three numbered steps.
  Choose **Open Plugins** and look for Tedix in your ChatGPT workspace.
  If it is missing and your workspace allows custom MCP servers, choose
  **Copy** in Tedix. In ChatGPT choose **+ → Add custom MCP server**, name
  it Tedix and paste `https://connect.mcp.tedix.dev/mcp`. Keep OAuth for
  sign-in, review the warning and choose **Create as a plugin** if you
  agree. Sign in to Tedix and check that the row shows **Connected**.
- **Devin and OpenCode.** Choose **Connect** and finish browser sign-in.
  Tedix checks the connection after sign-in. Choose **Check connection** to
  check an app you already connected.
- **T3 row (optional).** One app that runs several agents side by side.
  You don't need it to use Tedix. Choose **Connect** on the T3 row. Tedix adds its
  MCP server to the app's settings, opens the app when needed, and checks that
  at least one agent inside it is ready.
  To let Tedix hear when a run in that app ends, see
  [Follow finished runs from the T3 app](./notifications.md#follow-finished-runs-from-the-t3-app).

To stop an agent taking tasks, switch it off in **Settings → Agents**. Which
agent takes which kind of task, the rules file and the project folder are
under **Advanced**. Tasks run only while Tedix is open, so turning on an agent
also turns on **Open at login** in **Settings → General**. Switching off the last agent turns it off again.
To see this Mac's agents and what they are doing, open
[Computers and shared limits](./computers.md).

After a restart, sign in to macOS so Tedix can open and pick up tasks.
If FileVault is on, someone must unlock the Mac first.

### Use a chat and a browser tab side by side

- [Pop a chat out into its own window](./chat.md#pop-a-chat-out-into-its-own-window)
  to keep it open while you do something else.
- [Let a tedi use a browser tab you opened](./mac-machine-tools.md#let-a-tedi-use-a-browser-tab-you-opened)
  when it needs a site you are signed in to.

## Run your first task on a Mac

Give a task to Claude Code, Codex or another agent and let it do the work on
your Mac. On a new Mac you turn the agent on once. After that, tasks start
by themselves.

You need:

- the Tedix app, open and signed in to your team;
- an agent app on this Mac and an account for it, such as Claude Code or Codex;
- an organization owner who approves the agent. If you are an owner, you can
  do this yourself.

### Turn on the agent

Choose **Use** followed by the app name, such as **Use Codex**, during setup or in
**Settings → Agents**. If you already have a task that waits for a computer,
open it and choose **Set up this Mac**. That opens
**Settings → Agents**.

Tedix then opens each step in your browser:

1. If you are signed out of the agent, sign in to its own account.
2. Allow this Mac to work for your organization.
3. Approve the agent. The approval page opens by itself. If you are not an
   owner, ask one to approve it. You can go on working while you wait.

You don't need **Connect** for this. Connect lets you use Tedix inside the
agent's own app.

### Give it a task

1. Open **Chat** and describe the task. Start small, for example “Write one
   line with today's date.”
2. Choose **Prepare a background task**, the task button in the message box.
   Say what the agent should deliver, choose the agent you turned on and a
   project, then choose **Start background task**.
3. Open the task in **Work** to follow it. The page shows the latest run and
   its result. Read the result before you mark the task complete.

To give the agent a task you already have, open it in **Work** and choose the
agent under **Who should do this task?**.

### If the task still waits

- **“This task is waiting for a computer with Codex.”** Tedix found no Mac with that
  agent turned on. The name in the message is the agent the task needs. Turn on
  that agent, or choose another one under **Who should do this task?**. Check that the Tedix
  app is open and the Mac is awake.
- **The approval is still open.** In **Settings → Agents**, choose
  **View request** next to the agent. Tedix keeps the request, also when you
  quit the app. After 15 minutes the app stops checking; choose **Retry**
  once an owner has approved.
- **You closed the browser before you finished.** Choose **Open sign-in
  again**, or **Cancel** and start over.
- **The agent is on and nothing happens.** Choose **Check this Mac** in the
  Tedix menu. It names the first thing to fix.
- **The menu says Tedix is already receiving work outside this app.** Another
  copy, such as `tedix supervise` in a terminal, does this Mac's work. Stop it,
  then right-click the Tedix icon in the menu bar and choose
  **Resume Work on This Mac**.
- **Something else holds the task back.** The task page gives the reason. See
  [Waiting and paused](./computers.md#waiting-and-paused).

## Run setup again

Choose **Tedix → Set up this Mac…**. Replacing the app in Applications keeps
your saved setup, including your local workspaces. To test the first launch from
scratch, create a separate macOS user in **System Settings → Users & Groups**
and open Tedix there. Your current macOS user keeps its local workspaces and sign-ins.

## Quitting and updating

Keep Tedix open while a folder task runs. Closing the local window or
switching folders can stop the run. Reopen the folder and check **Latest
run** and any file changes before trying again.
A task that Tedi was doing goes on in the same chat once the folder is open
again.

Tedix looks for a new version every hour, and again when you come back to
its window after 15 minutes or more. It downloads a new version by itself.
Then **Update ready** appears in the sidebar, and **Update Tedix** in the
app menu and the menu bar menu. Click it to update now, or quit Tedix: the
downloaded version is installed when Tedix quits and opens next time.
While no task runs on this Mac, Tedix also keeps its own command-line tool
current without asking.

Without sign-in, Tedix does not look for updates by itself: when your version
is more than 14 days old, a reminder with its date appears above your local
workspace and in the menus, and Tedix contacts the update server only after
you click it.

Tedix Cloud is open by invitation; see [Release status](./release-status.md).
