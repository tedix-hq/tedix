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
visibility: public
---

# Notifications

Tedix OS can send web push alerts when a run needs your attention or finishes.
Tedix Desktop has a separate macOS setting for tasks that run on your Mac.
You can also catch up in the [Inbox](./inbox.md) without enabling either kind
of notification.

## What sends a web push alert

- **Approval requested:** an action needs your approval.
- **Input requested:** a run needs an answer before it can continue.
- **Run finished:** a run you started completes.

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
or device settings and try again. If Tedix says push is not configured for
your installation, use the Inbox and [Needs you](./needs-you.md) to catch up.

Use **Mute projects** or **Mute workspaces** on the same page to quiet run
alerts from specific places. Approval requests can still arrive for muted
projects and workspaces.

## Task notifications in Tedix Desktop

The [Mac app](./desktop-app.md) can show a macOS notification when a task it
saw running on this Mac finishes, lands and still needs a check, needs your
answer, or fails to finish. These alerts stay quiet while a Tedix window is
in front. Select a task alert to open its Work Item.

In Tedix Desktop, open **Settings → This Mac** and use **Notify about tasks**
to turn these alerts on or off. This setting is separate from web push. If
Mac task alerts are on but you don't see them, check **System Settings →
Notifications** on your Mac and allow notifications for Tedix.
