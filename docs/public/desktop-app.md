---
sidebar:
  order: 15
title: "Desktop app (beta)"
topic: "Getting started"
resource_type: tutorial
description: "Download the Tedix app for Mac, sign in, and connect your agents without a terminal."
summary: "Download and set up the Tedix app for Mac"
read_when:
  - Installing Tedix on a Mac
  - Connecting Claude Code, Codex, Devin or OpenCode to Tedix
visibility: public
---

# Desktop app (beta)

The Tedix app brings your Tedix organization to your Mac and lets your agents
pick up Tedix tasks on this computer. You set everything up with clicks;
no terminal is needed.

## Download

- [Download for Mac with Apple chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-arm64.dmg)
- [Download for Mac with Intel chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-x64.dmg)

Not sure which one? Open the Apple menu, choose **About This Mac**, and look
at **Chip**.

Desktop 0.1.105 and later are signed with Apple Developer ID and notarized.
If this Mac only allows App Store apps, your administrator can tell you how
to install software from identified developers.

## Set it up

1. Open the downloaded disk image. In **Tedix Installer**, drag **Tedix** onto **Applications**, wait for the copy to finish, then eject the disk image.
2. Open **Tedix** from Applications. If macOS shows its standard first-open
   confirmation for an app downloaded from the internet, choose **Open**.
3. In Tedix, choose **On this Mac** to try Tedix with no account (it shows the AI models
   and agent apps found on your Mac, and an optional Cloudflare connection for
   chat), or
   **Sign in** to use your Tedix account. Finish signing in in your browser
   and return to Tedix. The app can reuse an existing Tedix CLI sign-in on
   this Mac. If you enable local tasks, Tedix guides you through any
   additional permissions needed for the selected organization.
4. Tedix lists the agent apps it knows in one list: Claude, ChatGPT and
   Codex, Devin, OpenCode, Cursor, and an optional app that runs several
   agents side by side. Apps found on your Mac come first. Connect the ones you use, or choose **Continue** without any.
   Apps that are not installed show **Get** to open their download page.
   Tedix opens a sign-in page when an app needs one. If you install or open
   an app now, Tedix finds it when you come back.

If something stops working, choose **Check this Mac** in the menu bar menu,
the Tedix menu or Settings → General. Tedix checks its command-line tool,
your sign-in, each agent's connection and hooks, session reporting, tasks
and your project folder, then names the first thing to fix with a button
that fixes it.

You can connect an app later in **Settings → Agents**. To start over with an
app, choose **Remove Tedix** on its row, then **Connect**. Tedix asks first
and switches that app off for tasks. Removing Tedix ends only that install's
Tedix sign-in. Other agents, installs and CLI logins stay signed in. If
removal cannot reach the server, the connection stays so you can try again.
If you installed both the Mac app and a separate coding tool for the same
provider, Tedix uses the Mac app when its coding tool is ready.

- **Codex in ChatGPT and Claude Code.** Settings → Agents has a section for
  each app. Choose **Connect** to install the Tedix plugin supplied with the
  Mac app. For Codex, review the hooks in **Settings → Hooks** in ChatGPT. In
  Claude Desktop, open the **Code** tab once. Tedix looks for agents again
  when you come back to it; the round arrow next to **Agents** looks at once.
- **Chat and Cowork in Claude.** Choose **Connect Claude** on the Claude
  (Cowork) row. It opens Claude's own add-connector page with Tedix filled
  in: choose **Add**, then sign in to Tedix when Claude asks. There is
  nothing to copy or paste. If your Claude plan has no custom connectors,
  choose **Save the plugin file** and use **Add → Upload plugin** instead.
  For local hooks, use the **Claude Code** connection. Once the connector is
  signed in, the row shows **Connected**.
- **Chat in ChatGPT.** The ChatGPT (Chat) row lists three numbered steps.
  Choose **Copy** and **Open Plugins**. On chatgpt.com, choose **+ → Add
  custom MCP server**, name it Tedix and paste
  `https://connect.mcp.tedix.dev/mcp`. Keep OAuth for sign-in, accept the
  warning, choose **Create as a plugin** and sign in to Tedix. This needs a
  ChatGPT Business or Enterprise workspace that lets you add custom MCP
  servers. Once ChatGPT is signed in, the row shows **Connected**.
- **Devin and OpenCode.** Choose **Connect** and finish browser sign-in.
  Tedix checks the connection after sign-in. Choose **Check connection** to
  check an app you already connected.
- **T3 row (optional).** One app that runs several agents side by side.
  You don't need it to use Tedix. Choose **Connect** on the T3 row. Tedix adds its
  MCP server to the app's settings, opens the app when needed, and checks that
  at least one agent inside it is ready.
- **Shared team credentials.** When a supported password manager command-line
  tool is installed on your Mac, Tedix shows a **Sign in** button so you can
  sign in through your browser and load your organization's shared model
  settings without using a terminal.

To let an agent work on your Tedix tasks from this Mac, switch it on in
**Settings → Agents**. Each app shows its own icon. Which agent takes which
kind of task, the rules file and the project folder are under **Advanced**.
Tasks run only while Tedix is open, so this also turns on **Open at login**
in **Settings → General**. Switching off the last agent turns it off again.

After the Mac restarts, tasks resume only once someone logs in, because
Tedix opens at login. If FileVault is on, nothing can run before that: the
Mac waits at the unlock screen and macOS turns off automatic login. To have
tasks resume unattended after a crash or power cut, turn off FileVault and
turn on automatic login in **System Settings → Users & Groups**, and weigh
that against leaving the disk unencrypted. Otherwise expect someone to log
in after each restart.

## Work on a folder on this Mac

Choose **Open Tedix on this Mac**, then **Choose a folder** and pick a
folder or repository. You need no Tedix account. Tedix makes a workspace
named after the folder, with a **Tasks** app open in front. The workspace,
its tasks and their results stay on this Mac. A sample workspace is included
to look around.

1. In **Tasks**, describe what needs doing and pick who runs it under
   **Run with**:
   - **Claude Code on this Mac** works in the folder with your own Claude
     sign-in and subscription. It can read and edit files in the folder but
     does not run commands or use other connected tools. Claude Code sends
     the task and the files it reads to Anthropic.
   - **A model in Ollama, LM Studio or another OpenAI-compatible server**
     answers on this Mac. It sees the task and the names of the files at the
     top of the folder, not their contents. Start the app with a chat model
     before you open the folder.
2. Choose **Post task**, then **Accept task**. Within a few seconds the
   agent starts. The task shows the run and its result when it finishes.

Tasks run while Tedix is open. Choose **Change folder** to work on another
folder; each folder keeps its own workspace. Other agent apps, such as Codex
and OpenCode, cannot run these tasks yet.

- **Chat on this Mac** opens a separate chat with a model running in Ollama
  or LM Studio.
- In **On this Mac**, choose **Connect** next to **Claude Code** to give
  your own Claude Code sessions access to local workspace tools, including
  tools that can change files. Keep Tedix open and start a new Claude Code
  session to use the connection. Choose **Remove** on the same screen to
  remove it.
- **Connect Cloudflare** enables chat inside the local workspace. Sign in to
  Cloudflare, pick an account with Workers AI access, and enter your AI
  Gateway name if you use one. Cloudflare may charge that account for chat
  requests. Prompts and content used for the reply go to Cloudflare.

Choose **Back to setup** or close the window to return to sign-in.

## Run setup again

Choose **Tedix → Set up this Mac…**. Replacing the app in Applications keeps
your saved setup, including your local workspaces. To test the first launch from
scratch, create a separate macOS user in **System Settings → Users & Groups**
and open Tedix there. Your current macOS user keeps its local workspaces and sign-ins.

## Quitting and updating

If you quit Tedix while tasks are running on your Mac, they continue where
they stopped when you open Tedix again.

Tedix looks for a new version every hour, and again when you come back to
its window after 15 minutes or more. It downloads a new version by itself.
Then **Update ready** appears in the sidebar, and **Update Tedix** in the
app menu and the menu bar menu. Click it to update now, or quit Tedix: the
downloaded version is installed when Tedix quits and opens next time.

Tedix Cloud is open by invitation; see [Release status](./release-status.md).
