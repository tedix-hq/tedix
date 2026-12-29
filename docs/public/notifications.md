---
sidebar:
  order: 34
title: "Notifications"
topic: "Platform"
resource_type: guide
description: "Choose when Tedix sends web push alerts and when the Mac app notifies you about tasks."
summary: "Which events trigger notifications, how to enable or disable web push on each device, and how Mac task notifications differ"
read_when:
  - Turning web push on or off in a browser or installed web app
  - Checking which Tedix events send a notification
  - Managing task notifications in Tedix Desktop
  - Letting Tedix follow finished runs in the T3 app
visibility: public
---

# Notifications

Tedix OS can send web push alerts when a run needs your attention or finishes.
Tedix Desktop has a separate macOS setting for tasks that run on your Mac.
You can also catch up in the [Inbox](./inbox.md) without enabling either kind
of notification.

## What sends a web push alert

- **Approval needed:** an action needs your approval.
- **Your input is needed:** a run needs an answer before it can continue.
- **Your run finished:** a run you started completes.

If you already have the conversation open and in view, Tedix keeps it quiet.
Alerts contain a short update and a link to Tedix, without chat messages or
file contents. The Inbox also shows other activity, such as unread chats and
file changes.

## Turn web push on or off

1. Open Tedix OS on the device you want to change. On iPhone, add Tedix to
   your Home Screen and open it from there.
2. Open **Settings** and choose **Notifications** under **Personal**.
3. Under **Push notifications → This device**, choose **Enable notifications**
   and allow notifications when prompted. To turn them off, choose
   **Disable notifications** in the same place.
4. After enabling, choose **Send test notification** to check delivery. The
   test goes to your subscribed devices.

Repeat these steps in each browser or installed web app where you want alerts.
Turning them off in one browser or installed app leaves your other subscriptions
in place. If you previously blocked notifications, allow them in your browser
or device settings and try again.

If the page says push notifications are not available yet, the buttons and
**Mute projects** are hidden. They appear once push is set up for your
installation. Until then, use the Inbox and [Needs you](./needs-you.md) to
catch up, or turn on
[task notifications in Tedix Desktop](#task-notifications-in-tedix-desktop).

Use **Mute projects** or **Mute workspaces** on the same page to quiet run
alerts from specific places. Approval requests and changes to files you follow
can still appear in Inbox while a workspace is muted.

## Tasks given to you

Your Inbox tells you without any setup when someone gives you a task to do,
changes what it asks for, sends back a result you handed in, marks the task
completed or cancels it. The notice goes away when you open it. Open tasks stay
on Home under **Your tasks**.

It also reminds you once when a task you do yourself is due, from midnight on
that day in your time zone. If the date moves, you get the reminder on the new
day instead. You get no reminder for a date that was set, or a task you were
given, on the day it is due. Reminders appear only in the Inbox; Tedix sends no
email or push notification for them.

When someone moves the due or start date of a task you gave them, your Inbox
shows one notice with the old and the new date.

## Follow or mute one task or file

Open a task’s **More task actions** menu and choose **Task updates**. Follow the
task to see new comments, completion and cancellation grouped in Inbox. This
also works on a task you proposed. A mention is shown once, even if you follow
the task. Muting the task leaves mentions and review requests on their usual
paths.

Choose **File updates** in a workspace file’s menu to follow it even when the
workspace is muted, or to mute that file alone. **Use workspace setting**
restores the usual workspace behavior. Each menu shows what will appear in
Inbox while you’re away.

## Task notifications in Tedix Desktop

The [Mac app](./desktop-app.md) can show a macOS notification when a task it
saw running on this Mac finishes, lands and still needs a check, needs your
answer, or fails to finish. These alerts stay quiet while a Tedix window is
in front. Select a task alert to open its Work Item.

The first time a task runs on your Mac, Tedix asks in its window whether you want
these alerts. Choose **Turn on**, then allow notifications when macOS asks. If you
chose **Not now**, turn them on later next to **Task notifications** in Settings.

In Tedix Desktop, open **Settings → This Mac** and use **Task notifications**
to choose which alerts you get or turn them off. This setting is separate from web push. If
Mac task alerts are on but you don't see them, check **System Settings →
Notifications** on your Mac and allow notifications for Tedix.

## Follow finished runs from the T3 app

If you use the T3 app on your Mac, Tedix can hear when one of its runs ends:
finished, failed or stopped. You set this up from Tedix Desktop, with no
Terminal and no address to copy.

You need version 0.1.17 or later of that app, with its remote access
(**Settings → Sharing & access**) switched on, and you must be
an owner or admin of your Tedix organization.

1. In Tedix Desktop, open **Settings → Agents** and find **Run finished** on
   the T3 row.
2. Choose **Set up**. Your browser opens **Connections** with the app's
   address filled in.
3. Choose **Add server**. The app uses an older way to sign in, so Tedix asks why
   you need it and when to review it. Check both, then choose
   **Allow and add server**.
4. Choose to connect, then approve the sign-in. Tedix asks only to read your
   threads and runs.
5. Go back to Tedix Desktop. On the same row, select **Choose tedi**, pick the
   tedi (your organization's AI assistant) that should follow the runs, then
   choose **Follow runs**.

That tedi now gets a message each time a run ends, up to 12 an hour. It covers
every run the account you signed in with can see. The tedi answers in a new
chat called **News from** and the app's name, in your own private workspace.
Only you can open it. Deleting that chat also stops the messages.

The row shows two separate lines:

- **Connection** says whether Tedix is signed in to that app.
- **Delivery** says when a finished run was last passed to the tedi. It says
  **not set up** until that has really happened once, even after you choose a
  tedi. To see it work, let any run in the app finish and look again a few
  minutes later.

To pick someone else, choose **Change tedi**. The new tedi replaces the old
one. Choose **Stop** to stop the messages; the app stays connected.

If the row says finished runs need their own sign-in, your organization signed
in to the app earlier in a way that cannot send these messages. Choose
**Connect** and sign in once more. The earlier sign-in stays as it is.
