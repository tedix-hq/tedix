# Tedix desktop app

A small desktop app that opens the Tedix OS chat in its own window, stays in
the menu bar, sets up this Mac for Tedix without a terminal, and runs this
Mac's runners while it is open.

The app includes the `tedix` command-line tool. It copies it to
`cli/tedix` in its own data folder and links `~/.local/bin/tedix` to that
copy, so agents find it on your shell's `PATH`. The Tedix OS page runs
without access to the app or the computer.

Published builds of Tedix and Tedix Nightly are signed with a Developer ID
and notarized by Apple, so macOS opens them and their updates without a
warning. Tedix Local Build is signed only for the Mac that built it. No Linux
build is published yet; [Build for Linux](#build-for-linux) says how to make
one. On Linux, the browser tabs have been tested in a
container under X11; under Wayland the app starts again with
`--ozone-platform=x11`, because Wayland lets no app place its windows. A tab
that is not on screen gives no picture there and takes no key presses.

## Sign-ins from another browser

On a Mac, a person can bring the sign-ins of chosen sites from Chrome, Safari,
Firefox or another browser into Default browser tabs: from Settings → This Mac,
an empty Default tab, or the tab's menu. Only cookies are copied, never saved
passwords, and they stay on the Mac. Only the app's own window can start it, so
tedis and web pages cannot. **Remove imported sign-ins** undoes it.

## Develop on a Mac

From the repository root, run `bun install --frozen-lockfile` once.

- Run `bun run --cwd apps/desktop dev:watch` to open Tedix Dev. Editing
  desktop source, assets, HTML or CSS rebuilds and restarts Electron.
  Press Ctrl+C to stop the watcher.
- Run `bun run --cwd apps/desktop build:local` to build a locally signed
  app for this Mac and install it at `~/Applications/Tedix Local Build.app`.
  Quit the previous local build before rebuilding. Open the installed copy
  with `env -u ELECTRON_RUN_AS_NODE open "$HOME/Applications/Tedix Local Build.app"`.
  Shells started by agent apps set that variable and `open` passes it on; the
  app then exits at once, with no startup log and at most a
  `task_name_for_pid` line on standard error. This build fetches
  the published CLI and bundles the on-this-Mac workspace from the committed
  source (`HEAD`), so commit first and expect a long first build.
  The first build creates a private signing keychain and its password under
  `~/Library/Application Support/Tedix Local Signing`. Keep that folder private
  and in place. Switching from an ad-hoc build or losing this identity can
  require granting macOS permissions again. Local builds skip notarization.

Tedix Nightly and Tedix Local Build each have their own macOS profile and
browser sign-in link. They run the CLI bundled in the app for desktop
commands. The shared shell CLI and background runners are managed by Tedix.

### Control Mac

Open **File → Control Mac** or press Option+Shift+Space
(Control+Option+Shift+Space in Tedix Nightly, Option+Shift+Command+Space in
Tedix Local Build, so that two open copies never share a shortcut). Select
**Start voice** or type a task and choose **Run text**. To share one window
instead of the main display, choose it in **Settings** before starting.
Use **Teach me** to get pointers without allowing clicks.
When Control Mac points something out for you, it can also outline and label it
on the screen. The drawing only shows: it clicks nothing, and it goes away with
the next look at the screen or when you cancel. A drawing that is part of the
last answer stays until your next task or until you close Control Mac.

The panel, markers and drawing are kept out of the pictures the model sees. To
include them while debugging, start Tedix with `TEDIX_CONTROL_MAC_SHOW_OWN=1`.

The shortcut opens a small field under the menu bar with the keyboard in it, so
you can type at once and press Return. The button in the field starts voice, and
sends your text once you typed some. The line under it says what is shared and
whether Tedix asks first; open it for the full text and History. Escape, or the
× you see when you point at the field, closes it.

When you sign in to Tedix Cloud, Control Mac uses your account. It sends
your request and screenshots to Cloud. Voice also sends recorded speech.
Replies appear on screen without playing speech. Workspace permissions and credit limits apply.

If you chose **On This Mac**, open Control Mac settings to choose a running
local vision model or configure your own Azure resource with Azure CLI.
Local voice also needs whisper.cpp on port 8081.
Choosing Azure sends requests to that provider.

Say **Open** and an app's name as it is installed, as it is translated, or as
the app calls itself. When two apps share a name, Tedix does not pick one.

Allow screen recording, microphone access for voice, and Accessibility for
mouse and keyboard input when macOS asks. Review proposed actions in the
floating panel. **Mute** pauses voice input. **Stop** ends sharing and goes back
to the app you came from.

For fewer prompts, choose **Settings → Auto-approve routine actions**.
This stays on for voice and typed tasks until you turn it off. For each request,
Tedix can perform actions the model classifies as routine in the starting
window for up to two minutes. Review is still required for app launches,
repeated clicks, and actions classified as sensitive. The model can make
mistakes. Use a single shared window when possible. Agent requests keep
their own approval choice. Teach me always disables input.

To see the step list that follows a task, with sample data and no Mac control,
run `bun scripts/preview-mac-steps.ts` from `apps/desktop` and open the files it
names.

For fast local testing, run `DESKTOP_CHANNEL=local bun run --cwd apps/desktop dev:watch`
from the repository root with Tedix Local Build closed. They share a profile.

## What you can do

- **Keep Tedix in the menu bar.** Closing the window leaves Tedix running
  with its icon in the menu bar; it leaves the Dock until a window opens
  again. A click on the icon opens **New Chat…**. Type a message and press
  Return for Tedix Cloud, or choose **On This Mac** for a local model.
  Escape closes the launcher. A right click (or Control-click) opens a
  short menu: **Open Tedix**, **New Chat…**, a line when tasks are paused
  or not running, **Pause Work on This Mac** or **Resume Work on This Mac**, **Settings…** and
  **Quit Tedix**. Pause and Quit ask first while tasks run; paused tasks
  stay paused, also when the app opens again, until **Resume Work on This Mac**.
  The icon shows **!** when the supervisor stopped with a problem and waits for
  Resume, not during a pause or while the app tries again by itself.
  The app menu is short too: About, **Check for Updates…**, **Settings…**
  (`Cmd+,`), Hide and Quit; **File → New Chat** is `Cmd+N`. Opened at login, Tedix
  starts in the menu bar without a window.
- **Change settings before you sign in.** Signed in, **Settings…** opens the
  Tedix Settings page in the Tedix window. Before sign-in, during setup, in
  Tedix on this Mac, or after its start failed, it opens a small Settings
  window instead: appearance, Open at login and task notifications under
  General, your folder, models and work on this Mac under This Mac, the pages that
  need an account under Account, and diagnostics folded under Advanced.
  Press / to search. Escape clears a search. Press Escape again or choose
  **Close** to return to the window you were using.
- **See and pause remote requests.** On a Mac that accepts them, the
  menu bar menu has **Pause Remote Requests** (or **Resume Remote Requests**) and
  a line for requests to change this Mac that wait for your approval. **Settings → This
  Mac → Remote requests** lists the latest calls from
  `~/.tedix/machine-tools/audit.jsonl` with who asked, and the waiting
  approvals. Pausing writes `~/.tedix/machine-tools/paused.json`; the CLI then
  refuses every new call until you resume.
- **Use the Dock menu.** Right-click the Dock icon for **New Chat…**, **Tedix Home**, **Settings…** and a link to waiting decisions when the Dock badge shows a count.
- **Run this Mac's runners.** The app starts `tedix supervise`, which runs
  the runners in `~/.tedix/supervisor-runners.json`, as its own child
  process, and stops it when you quit (it waits up to 30 seconds before it
  stops the runners by force). A restart into an update, or a TERM signal
  from an installer, does not stop it: the supervisor and its runners go on
  while the app is replaced, and the new version takes the runners over. If
  Tedix does not open again within five minutes, the supervisor stops them.
  If it ends by itself, the app starts it
  again after 5 seconds, waiting longer after each quick end. Its output
  goes to `~/.tedix/supervisor.app.log`; its log stays
  `~/.tedix/supervisor.log`.
  - The first start on a Mac that ran the runners with the command-line
    tool's login service (`dev.tedix.supervisor`, from
    `tedix host-agent install`) unloads that service, deletes its file in
    `~/Library/LaunchAgents`, and turns on **Open at Login**, so the runners
    still start when you log in. The app does this on every start, so a
    later `tedix host-agent install` is undone too. Macs without the app keep
    using the login service.
  - A supervisor left behind by an app that was updated or crashed is asked
    to exit without stopping its runners (`SIGUSR2`), and the new one adopts
    them. Runners on an older command-line tool are replaced instead. A
    supervisor started from a terminal is left alone, and the menu says so.
  - A Mac with no runners starts them from **Set up this Mac**.
  - The copy run from source leaves the runners to the installed app; start
    it with `TEDIX_DEV_RUNNERS=1` to run them from there.
- **Chat in Tedix OS.** The window opens the organization you used last
  (`https://<organization>.os.tedix.dev/chat`), or `https://os.tedix.dev`,
  where the sign-in picks the organization. You stay signed in between
  launches. The window first opens at most of the screen, centred, and
  then keeps its last size and place (in `window.json` in the app's data
  folder) as long as that is on a connected screen. Links to other sites open in your default
  browser. Back, forward and reload are in the **View** menu.
- **Open New Chat from anywhere.** The shortcut opens the input bar even when
  Tedix is in the background. On Mac, the defaults are Option+Space in Tedix,
  Control+Shift+Space in Tedix Nightly and Command+Shift+Space in Tedix Local
  Build. Settings shows the shortcut for the copy you're using, or says if it
  is off or unavailable. Turn it off or pick another key in `hotkey.json` in
  that copy's data folder (`{"enabled": false, "accelerator": "Ctrl+Shift+K"}`).
- **Sign in with an emailed link.** Start the sign-in in the app and click the
  emailed link as usual. The page that opens in your browser offers to open
  the Tedix app, and the app window finishes the sign-in. Keep the app open
  until then: it takes only a link it asked for, once, within 10 minutes.
- **Sign in with Google or Apple.** They do not allow sign-in inside an app
  window, so the app opens your normal browser, also from **Tedix → Sign In
  with Browser**. Sign in there, confirm, and choose **Open the Tedix app**.
  The app waits 30 minutes for this, also across a restart. If the sign-in
  cannot finish, the app says why and offers to start again. Once you are
  signed in, the menu shows who is signed in instead.
- **First run.** Choose **Try on this Mac** to open the native folder picker
  and start with no account, or **Sign in to Tedix Cloud** to use a Tedix
  account. Cancel in the picker returns to the welcome screen. The optional
  **AI options for this Mac** link lists the AI models found on this Mac
  (Ollama, LM Studio, another OpenAI-compatible server such as LLM Gateway),
  the agent apps found on this Mac, and the optional Cloudflare connection
  (Workers AI, AI Gateway); a missing model is normal. When Ollama's models
  use, or can use, more than half of the Mac's memory, this list, **Options**
  and the bar above the local workspace say so and how to limit it. Tedix
  only reads from Ollama and never changes its settings. After sign-in, the guide goes straight to your
  apps, each with its own icon, and looks for apps again in full when you
  come back to it (at most every 15 seconds). The setup guide is also in
  **Settings → This Mac**.
- **Choose a Tedix account on this Mac.** In **Settings → Agents**, choose
  **Choose Tedix account…** for Codex or Claude Code. Codex lists the accounts
  linked to its Tedix app. Claude Code reads the profile on each connected Tedix
  MCP endpoint. Pick an email to see which identity the live profile call used.
  Desktop saves the preference in the host’s local instructions for new sessions.
  Each Mac can have its own preference while both accounts stay connected.
- **Connect an app.** Tedix looks for Mac apps and command-line tools
  separately. If both are installed for the same provider, Tedix uses the
  Mac app's executable. Choose **Connect** to add Tedix to a detected coding tool and
  start its browser sign-in. Claude Code and Codex can check the connection
  with a Tedix read. Fresh ChatGPT Work and Claude Code installs use the
  bundled native plugin marketplace, with hook review in the host. For
  Claude (Cowork), **Connect Claude** opens Claude's own add-connector
  dialog with the Tedix connector filled in, and the row shows Connected
  once the account's connector checks in. If custom connectors are
  unavailable, save the bundled plugin ZIP for Claude's upload screen.
  In **Settings → Agents**, choose **Check plugin** under Codex to read your
  Tedix profile through the workspace plugin using your preferred account.
  The plugin installed on this Mac is listed separately. Under **ChatGPT (Chat)**,
  **Check again** looks for a ChatGPT authorization for the selected organization
  and a successful Tedix call in the past day. To test it, ask ChatGPT to
  show your Tedix account, then check again. Use **Open Plugins** to set it up.
  Local tasks and session sharing are configured separately.
- **The command-line tool.** With no `tedix` installed, the app links its own
  copy and adds `~/.local/bin` to your shell profile if it is missing. A
  separate install is left alone until you choose **Let the app manage it**:
  the app keeps your file as `~/.local/bin/tedix.before-app`, links its copy
  and restarts the runners. **Use the separate install again**
  reverses it.
- **Updates.** The app and the command-line tool update together as one
  thing, "Tedix". The app looks for updates when it starts, every hour,
  and from **Tedix → Check for Updates…**:
  - It downloads a newer app in the background and refuses one whose
    SHA-256 differs from the manifest. After Check for Updates…, the sidebar
    entry and the menus show "Checking for updates…" and then
    "Downloading update… 40%".
  - It then says "Preparing update…" and does the slow parts of the first
    start while the current version keeps running. It runs the new app once
    without opening it, because macOS checks a new app when it first runs.
    The first time you use **On this Mac** after installing or updating
    Tedix, it downloads the workspace for that version and your Mac's chip.
    It checks the size and SHA-256 before unpacking the files in the app's
    data folder. Later starts of that version use the files already there.
  - Then **Restart to update** appears at the bottom of the Tedix OS sidebar,
    above the account row (in the bottom-left corner without a sidebar). The
    app draws it over the page and moves the account row up while it is
    there.
  - One click updates, with no question: the app restarts into the new
    version and puts the newest command-line tool in place before it
    starts the runners; with only a newer command-line tool, it does that
    without a restart. Running tasks keep going. While it restarts, the
    window shows "Restarting Tedix…" instead of going blank. The new
    version is copied next to the installed app before the old one quits,
    so only a quick swap happens with no window open. The new start
    reopens the page that was open, and "Updated to <version>" shows once
    in the entry and fades out.
    A folder workspace on this Mac, without a sign-in, also reopens the page
    that was open once the workspace has started again.
  - If a download, a check you asked for or an update fails, the entry and
    the menus say "Update failed · Try again"; a click tries again, and
    Settings › This Mac says why.
  - Before downloading, the app compares free space with what the download
    and the unpacked app need, and says how much to free ("Disk full · Free
    312 MB"; German in a German app). If unpacking runs out of space, the
    checked download is kept, so the next try checks it again and only
    unpacks. A lost connection and a damaged file have their own short text.
  - Without sign-in the app makes no update request by itself. Once the build
    date inside the app is more than 14 days old, the entry, the menus and the
    bar of Tedix on this Mac say "This version is from 27 December. Check for
    updates"; the click runs the normal check.
- **Nothing in use is replaced without a click.** Replacing the command-line
  tool can interrupt tasks. While no task runs on this Mac, the app puts a newer
  command-line tool in place by itself and shows no update entry; idle runners
  move to it on their own. Choose **Install When Mac Is Idle** to allow one
  restart for the downloaded app after five minutes without input and a check
  that no tasks are running. Close Settings, setup and local workspaces first.
  Choose **Cancel Idle Update** to withdraw that request.
  When the click has to restart the app first, it leaves a note in the
  app's data folder (`update-after-restart.json`) that is good for five
  minutes and for one start: the app deletes it as it starts, and only a
  start that found a fresh note applies the command-line tool. Any other
  start (at login, after installing the app by hand, after a crash) changes
  nothing while a task runs. macOS gives folder access to the app that starts
  the runners, so a new version of the tool keeps it.
- **Go back, and see what is wrong.** The app keeps the command-line tool
  from before. **Settings → This Mac** offers **Go back** after an update that failed, which swaps the two and restarts the runners. The
  app never goes back by itself. If `tedix supervise` or every runner stays
  down after a restart, the app says that it
  couldn’t resume work on this Mac, shows one notification, and points to
  **Resume Work on This Mac** or **Check this Mac** in the menu bar menu.
  If some sessions could not be reopened because macOS does not let Tedix
  read their folder, the app says which folder; it does not treat that as
  runners being down. Keep checkouts outside Documents, Desktop and
  Downloads. `tedix update`
  and `tedix rollback` in a terminal work on the app's copy too; the runners
  use the new version after the next start of the app.
- **Hear when a task ends.** When a task this app saw running on this Mac
  finishes, lands waiting for a check, fails or needs your answer, macOS
  shows one notification with its title; clicking it opens the Work Item.
  The app reads how the task ended from the runner's receipt, so tasks that
  ended before the app started stay quiet. Nothing shows while a Tedix
  window is in front. **Settings → This Mac → Task notifications** turns
  this off. Tedix asks first, in a line above the page once a task runs on
  this Mac; macOS asks for permission only after **Turn on**, there or in
  Settings. Any use of Electron's `Notification`, `isSupported()` included,
  makes macOS ask, so code goes through `src/mac-notifications.ts`.
- **See why a browser tab did not open.** When a tedi asks for a tab while
  its chat is not on screen, a line above the page says so, with **Go to chat**
  when the app knows where that chat is. It shows with Mac notifications off
  or not yet asked about, and names neither the site nor the chat.
- **Change every setting in one place.** **Tedix → Settings…** (`Cmd+,`)
  shows the same Settings page as the web, inside the app window; Escape or
  a link to another page goes back to Tedix. Two sections exist only here,
  because they are about this Mac: **This Mac** (name, "Let tedis
  edit files and run commands", the tasks running now, a model on this
  Mac, a sample workspace, the version and update row with **Check for
  updates**, **Check this Mac** with its fix and **Copy details**, and the
  sessions: one switch, a tab per agent, a searchable project list) and
  **Agents** (the Claude and
  ChatGPT apps, and one row per agent with its next step and a
  switch that lets it take tasks; **Ready** only after Tedix worked inside
  it; one round arrow beside the title looks for agents again; routing,
  rules file and project folder under a collapsed **Advanced**).
  Appearance is the one shared control on the page: it follows your
  Tedix profile and applies to this app too.
  Every button answers at once: it shows a spinner and what it is doing
  ("Checking…", "Signing in…") until it finishes, and the row then shows
  the result. The version row says what the update entry says: checking,
  downloading with its percent, ready with **Restart to update**, failed
  with **Try again**, or up to date and when it was checked. A tool's switch starts or stops only that
  tool's runner: the supervisor reads `~/.tedix/supervisor-runners.json`
  by itself, so other tools keep their tasks.
  **Use Claude Code** (or **Use** followed by the app name) prompts you to sign in if needed, opens
  this Mac's separate authorization in the browser, then opens the approval
  of the new runner and starts it once you approve. No project
  folder is needed for non-code tasks. Enabling tasks turns on the visible
  **Open at Login** switch in This Mac; chat-only and demo setup leave it off.
- **Update when you choose.** While an app update is ready, **Restart and Install** with the version
  also shows in the app menu and the menu bar menu. **Check for Updates…**
  in the menu updates at once when one is found, else opens Settings ›
  This Mac with the result. **Check for updates** in Settings only checks
  and shows the result in its row.
- The app reads `https://downloads.tedix.dev/latest.json` and remembers the
  version. That is all it does by itself. The update entry appears for
  the newer of that version and the copy inside the app when it is newer
  than the app's copy in `cli/tedix` in its data folder and
  `~/.local/bin/tedix` is that copy. A copy inside a new app is used without
  asking only on a first run, when the data folder has no copy yet.
- After the click (and, with a newer app, the restart) the app downloads
  `releases/<version>/tedix-<version>-darwin-<arm64|x64>` and refuses it
  unless its SHA-256 is the one in that release's `SHA256SUMS`. Same rules
  as the app's own update: https from that host only, no redirects.
- The new file is written beside the copy, signed the same way, started once
  to check its version, and renamed over the copy. The copy before is kept
  as `cli/tedix.other-app`; **Go back to version Y** swaps the two files.
  `tedix update` keeps its own `cli/tedix.previous`, which `tedix rollback`
  puts back.
- Then the app stops its `tedix supervise`, starts it again on the new file,
  and waits up to three minutes for the switched-on runners. It reports
  runners as down only when `tedix supervise` is not running or no runner
  started. Lines with "could not read"
  in `~/.tedix/supervisor.log` since the reload are shown as a note about
  folder access, not as a failure, and nothing is put back by itself.
- To keep installed apps from offering a CLI version, do not move
  `latest.json` to it; the app has no pin of its own.

## Package the regular Mac app

From `apps/desktop`, replace `X.Y.Z` with the release version. The following
builds the app and disk image for each chip. See [Files a release must
publish](#files-a-release-must-publish) for signing and publication.

```sh
bun install --frozen-lockfile
bun scripts/fetch-cli.ts arm64
bun scripts/fetch-cli.ts x64
DESKTOP_SOURCE_SHA=$(git rev-parse HEAD) DESKTOP_WORKSPACE=fetch \
  bun run package stable X.Y.Z arm64 x64
```

An installed app replaces itself only when it runs from a folder it can write
to, such as Applications. The first install is still by hand.

## Build for Linux

A Mac or a Linux computer builds two files for each chip: a `.deb` package for
Ubuntu and Debian, and an AppImage for other systems. Both hold the Linux
command-line tool and the plugin, and no local workspace, so the person signs
in to Tedix Cloud. They are not signed.

```sh
bun scripts/fetch-cli.ts arm64 --linux
bun scripts/fetch-cli.ts x64 --linux
bun run package stable X.Y.Z arm64 x64 --linux
```

This writes `dist/Tedix-X.Y.Z-linux-<arch>.deb` and
`dist/Tedix-X.Y.Z-linux-<arch>.AppImage`; the names of a nightly build start
with `Tedix-Nightly-`. Install the package with
`sudo apt install ./Tedix-X.Y.Z-linux-<arch>.deb`. Tedix and Tedix Nightly are
separate packages, so both can be installed. The person makes an AppImage
executable and opens it; a computer without FUSE runs it with
`--appimage-extract-and-run`.

Web pages run only inside Chromium's sandbox. Ubuntu 24.04 blocks the user
namespaces the sandbox needs, except for programs with an AppArmor profile,
and the `.deb` installs one for Tedix. An AppImage cannot, and its launcher adds
`--no-sandbox` there. The installed app never runs that way: it opens no page,
says what to do instead, offers the download page and ends. Check the sandbox
on a virtual machine, because a container does not have Ubuntu's restriction.

The app on Linux starts `tedix supervise` and keeps its command-line tool
current the way the Mac app does. It does not replace itself: when
`latest.json` names a newer version it says so once and offers the download
page, so a Linux release needs no entry in `manifest.json`. Opening the app
starts the saved runners again and keeps a pause. Open at login is for macOS
only, so after a restart of the computer the person opens Tedix themselves.
A right click on the tray icon opens nothing on Linux, so the **Tedix** menu holds
**Pause Work on This Computer** and **Resume Work on This Computer**.

## Check the app on a throwaway Mac

`scripts/test-mac.ts` starts a clean virtual Mac and lets an agent see, click
and type in it. It works while the host Mac is locked, because it uses the
virtual Mac's own screen. It needs an Apple silicon Mac with
[Tart](https://tart.run), [uv](https://docs.astral.sh/uv/) and the image named
in the script. Run it from the repository root:

```sh
bun apps/desktop/scripts/test-mac.ts create                  # prints the name
bun apps/desktop/scripts/test-mac.ts shot <name> screen.png  # look at it
bun apps/desktop/scripts/test-mac.ts click <name> 512 400    # point in the last screenshot
bun apps/desktop/scripts/test-mac.ts type <name> "hello"
bun apps/desktop/scripts/test-mac.ts key <name> enter
bun apps/desktop/scripts/test-mac.ts delete <name>
```

`create` prints the Mac's name when Tart's VNC address is ready. Take
screenshots until the desktop shows. VNC works even if the guest has no
network address. Before installing, run the internet check printed by
`create` in the guest's Terminal. If the guest cannot reach Tedix downloads,
see [Use a host proxy](#use-a-host-proxy).

The script cannot drag, so install the app from the Terminal window that is
open when the virtual Mac starts. Type these lines one at a time, each followed
by `key <name> enter`:

```sh
curl -fL -o t.dmg https://downloads.tedix.dev/desktop/latest/Tedix-darwin-arm64.dmg
hdiutil attach -nobrowse t.dmg
cp -R /Volumes/Tedix*/Tedix.app /Applications/
open /Applications/Tedix.app
```

For an older regular version, use that release's DMG. For Nightly on Apple
silicon, unzip the release ZIP and copy `Tedix Nightly.app` to Applications.
For steps without an account, choose **Try on this Mac**.

- Take a screenshot after every step. A click or a typed letter can be missed.
- Join the keys of a shortcut with hyphens. Use `meta` for the Option key on
  the test Mac's VNC keyboard. To open Control Mac in Tedix Nightly with
  Control+Option+Shift+Space, run
  `bun apps/desktop/scripts/test-mac.ts key <name> ctrl-meta-shift-space`.
- Shortcuts with the Command key do not arrive. Use the menus.
- macOS runs two virtual Macs at a time. If both are taken, wait; never stop
  one you did not create. Delete yours when you finish. It deletes itself
  after two hours.
- The script refuses any Mac it did not create. Do not work around that, and
  do not use it to see the host's own screen.
- You may sign in there as one of the two test accounts, within the
  [limits for test sign-ins](../../docs/public/live-checks.md#limits-for-test-sign-ins),
  and answer what macOS asks about the Tedix app. Never sign in as a real
  person or to an Apple Account. If a test requires reading Safari history
  from Terminal during sign-in, Terminal needs **Full Disk Access** in the
  guest's **System Settings → Privacy & Security**. Remove that access when
  the test is done.
- The image has its own security settings, so it does not show how macOS
  treats a downloaded app on a normal Mac.

### Use a host proxy

If the guest has no usable address (for example, it has a `169.254.x.x`
address), set an unused IPv4 address on the guest's Ethernet interface in
**System Settings → Network → Ethernet → Details → TCP/IP**. On the Tart
network with host address `192.168.64.1`, use an unused address on
`192.168.64.0/24` and subnet mask `255.255.255.0`. Check from the guest
that it can reach `192.168.64.1`.

If the host already provides an HTTP CONNECT proxy, use it only if its
listener is restricted to the test Mac network at `192.168.64.1`. In the
guest's Terminal, replace `PORT` with the configured port:

```sh
export HTTPS_PROXY=http://192.168.64.1:PORT
curl --noproxy '' --proxy "$HTTPS_PROXY" -fsS -o /dev/null --max-time 15 https://downloads.tedix.dev/desktop/nightly/latest.json
```

If that check succeeds, use the same Terminal for the download. To run
Tedix through the proxy, quit the app if it is open and launch its
executable from that Terminal so it gets the proxy settings:

```sh
NODE_USE_ENV_PROXY=1 /Applications/Tedix.app/Contents/MacOS/Tedix
```

Use the installed bundle and executable names for a Nightly or Local Build.
This option only sets up the guest; it requires no changes to host services,
VPN or routes.

### Swap test builds without granting permissions again

macOS ties Accessibility and Screen Recording to an app's signature. An ad-hoc
build gets a new one each time, so build for the test Mac with `--test`:

```sh
bun scripts/fetch-cli.ts arm64
bun run package nightly 0.2.0-nightly.20261130.1 arm64 --dir --test
```

This writes `dist/test/mac-arm64/Tedix Nightly.app` and the public certificate
`dist/test/tedix-test-build.pem`. The first run creates a signing identity in
its own keychain under `~/Library/Application Support/Tedix Test Signing`. Keep
that folder private and in place, and never trust the certificate on your own
Mac. Copy both files to the test Mac and trust the certificate there once:

```sh
sudo security add-trusted-cert -d -r trustRoot -p codeSign \
  -k /Library/Keychains/System.keychain tedix-test-build.pem
```

Install the app, and allow Accessibility and Screen Recording once. For the
next build, quit the app, replace it at the same path and open it again. An
app that was allowed while ad-hoc signed has to be removed and allowed once more.

A `--test` build is never published. Release builds do not use this identity:
the signer refuses an app that was not packaged with `--test`.

## Package a nightly

From `apps/desktop`, run the following with a release version such as
`0.2.0-nightly.20261130.1`. The date is UTC and the final number increases
for builds on the same day.

```sh
bun scripts/fetch-cli.ts arm64
DESKTOP_SOURCE_SHA=$(git rev-parse HEAD) DESKTOP_WORKSPACE=fetch DESKTOP_ARCHS=arm64 \
  bun run package nightly 0.2.0-nightly.20261130.1 arm64 --dir
```

Packaging writes `dist/nightly/mac-arm64/Tedix Nightly.app`. Nightly is
published for Apple silicon only, as an update ZIP without a disk image.
Pass an exact published CLI version after the architecture in the
`fetch-cli.ts` command to pin the CLI. Use `--file path` in its place to
bundle a separately built CLI.

## Build the local workspace

Set `DESKTOP_WORKSPACE=fetch` on `bun run package` for a published Mac build.
It leaves the local workspace out of the app. By default the packager copies
the archive into the app.
`bun run build`, `bun run build:local` and test Mac builds with `--test` keep
the archive so they work without a published release.

With `DESKTOP_SOURCE_SHA` set to the product commit, `bun run compile` builds
the workspace and Mac helpers for `arm64 x64` by default. Set `DESKTOP_ARCHS`
to a space-separated list to choose which to build. Use the same chips as
the arguments to `bun run package`.
With neither variable set, `bun run compile` builds no workspace: a release
that has already built and signed it packages the app that way.

The local workspace brings its own Node.js, Bun and PostgreSQL 17, so **On
this Mac** needs no Docker or developer tools. PostgreSQL starts and stops with
the local workspace, listens on this Mac only, and keeps its data in
`Local Workspace/workspace/postgres` in the app's data folder.
`scripts/package-postgres.ts` pins the build it downloads.
Packaging also builds the screens, so a person's Mac does not. A start with
other chat settings than the packaged ones builds once and keeps the result.
Building for the other Mac architecture needs no Rosetta: the screens are built
with the packaging Mac's own tools.

## Files a release must publish

Sign and notarize the app before making its update ZIP with
`ditto -c -k --keepParent`. For the regular app, rebuild and sign the disk
image from that app. For example, create the regular app's update ZIPs
after signing and notarization with these commands.

```sh
ditto -c -k --keepParent dist/mac-arm64/Tedix.app Tedix-X.Y.Z-darwin-arm64.zip
ditto -c -k --keepParent dist/mac/Tedix.app Tedix-X.Y.Z-darwin-x64.zip
```

For the regular app, publish `Tedix-<version>-darwin-<arch>.dmg`,
`Tedix-<version>-darwin-<arch>.zip` and
`Tedix-<version>-local-workspace-darwin-<arch>.tar.gz` for both `arm64` and
`x64` under `desktop/releases/<version>/`.

For Nightly, publish `Tedix-Nightly-<version>-darwin-arm64.zip` and
`Tedix-Nightly-<version>-local-workspace-darwin-arm64.tar.gz` under
`desktop/nightly/releases/<version>/`.

The workspace archive comes from `local-workspace/<arch>/local-workspace.tar.gz`.
With `LOCAL_WORKSPACE_FOLDER=1`, the build instead leaves
`local-workspace/<arch>/workspace/`. Sign the programs inside and pack the
contents of that folder at the root of the archive. In either case publish
the archive with signed programs under the release name above.

Put `manifest.json` beside the files with the same `version` and an `assets`
array with each final file's `name`, `sha256` (64 lowercase hex digits) and
`size` in bytes. Once the files are available, publish
`{"version":"<version>"}` to `desktop/latest.json` or
`desktop/nightly/latest.json` for the matching channel.

## Where things are

| File                        | What it does                                          |
| --------------------------- | ----------------------------------------------------- |
| `src/main.ts`               | Starts the app and wires its modules together         |
| `src/desktop-windows.ts`    | Creates and manages the main and setup windows        |
| `src/desktop-menu.ts`       | Builds the app, menu bar and Dock menus               |
| `src/desktop-sign-in.ts`    | Handles app sign-in, browser sign-in and callbacks    |
| `src/desktop-ipc.ts`        | Registers handlers for commands from app pages        |
| `src/desktop-updates.ts`    | Coordinates app and CLI updates and their prompts     |
| `src/desktop-panel.ts`      | Publishes panel state and shows task notifications    |
| `src/setup-*.ts`            | The setup steps: agents, sign-in, running tasks       |
| `src/cli.ts`                | Copies, links and updates the app's command-line tool |
| `setup.html`                | The Set up this Mac window (`src/onboarding.ts`)      |
| `ui.css`                    | Colours, buttons, switches and cards of both windows  |
| `src/icons.ts`              | The small drawings both windows use                   |
| `scripts/fetch-cli.ts`      | Fetches the command-line tool for a build             |
| `scripts/test-mac.ts`       | Runs a throwaway Mac for checking the app             |
| `src/update.ts`             | Finds, checks and installs a newer app                |
| `update.html`               | The update entry (`src/update-button.ts`)             |
| `src/log.ts`                | Writes the log file                                   |
| `src/status.ts`             | Reads the status from the CLI and the files it keeps  |
| `src/task-notifications.ts` | Notices when a task on this Mac ends                  |
| `src/runners-file.ts`       | Edits `supervisor-runners.json`                       |
| `src/runners.ts`            | Starts and stops `tedix supervise` as a child process |
| `input.html`                | The menu bar's input bar (`src/input-bar.ts`)         |
| `src/shell.ts`              | Finds and runs `tedix`                                |
| `src/browser-site-*.ts`     | Asks before a site uses the camera, location and more |
| `src/ui-dom.ts`             | Shared DOM, action button and focus helpers           |
| `src/setup-controls.ts`     | Setup actions and the check-again button              |
| `src/agent-tool-*.ts`       | Coding tool controls and status rows for setup        |
| `src/chat-connectors.ts`    | ChatGPT and Claude connector controls for setup       |
| `src/this-mac-check.ts`     | Finds the next setup problem on this Mac              |
| `src/preload.ts`            | The few functions the app's own pages may call        |
