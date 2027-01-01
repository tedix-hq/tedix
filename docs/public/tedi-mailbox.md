---
sidebar:
  order: 66
title: "Use a tedi's mailbox"
topic: "Working with agents"
resource_type: guide
description: "Set up a tedi's email address, manage trusted senders and recipients, and read its inbox."
summary: "How to manage incoming and outgoing email for a tedi in Tedix OS"
read_when:
  - Setting up a tedi to receive email
  - Choosing trusted senders or recipients
  - Reading a tedi's email threads
  - Filing mailed attachments into a workspace
visibility: public
---

# Use a tedi's mailbox

A tedi can have its own email address. For example, you can give a supplier
the address of a tedi that handles invoices. Mail that passes the sender and
spam checks appears in the tedi's inbox and can start a turn so the tedi can
act on the message or reply.

## Find or enable the address

1. In Tedix OS, open **Team → Tedis**, select the tedi, then open **Email**.
2. Under **Mailbox**, use the address marked **Active**. If you see **No
   mailbox yet**, select **Enable mailbox** to create the primary address
   from the tedi's short name, such as `billing@tedix.tech`.
3. Set **Who this tedi trusts by email** before sharing the address.

Use **Pause** beside an address to keep it while stopping new mail to that
address from starting a turn. Use **Resume** to turn it back on. Changing
mailbox settings requires permission to manage the tedi.

## Choose who may email the tedi

Under **Who this tedi trusts by email**, enter **Trusted senders** one per line. Use a full
address such as `invoices@example.com` for one sender, or `@example.com`
for senders at that domain. Active members and active tedi addresses from
your organization can also qualify as trusted. Tedix checks the message's
email authentication before trusting any sender.

Trusted mail can start a turn with the tedi's usual tools and permissions.
Under **Email from everyone else**, choose how to handle other senders:

- **Let the tedi send a short reply**: the tedi answers but does nothing else.
- **Move to spam**: the message goes to **Spam** and the tedi does not read it.

Mail scored at or above the **Spam score limit** goes to **Spam** even if the
sender is trusted. The default is 5; a lower number is stricter. Select
**Save** to apply your changes.

## Choose who the tedi can email without approval

**Trusted recipients** applies to outgoing mail. It is separate from
**Trusted senders**: trusting an address for incoming mail does not add it
to the outgoing list.

If you have permission to manage organization settings, enter a full address
under **Email address** and select **Trust address**. Add each recipient
separately; whole domains and wildcards are not accepted.

For the tedi to send without an approval card, every recipient must be on
the list, including anyone in Cc or Bcc. A reply can skip approval when its
recipient is on the list. If the list is empty, every email the tedi sends
needs approval. To require approval again for a recipient, select **Revoke**
next to the address and confirm.

## Read the inbox

1. On the tedi's **Email** tab, find **Inbox**. It starts on **Open**. Choose
   **Archived**, **Spam**, or **All** to look for other threads.
2. Select a thread by its subject to read its messages and any replies.
   Opening an unread thread marks it as read if you have permission to
   update the tedi. Use **Download** for an attachment when available.
3. Use **Archive** to move a thread out of **Open**, or **Mark spam** to
   move it to **Spam**. Use **Unarchive** or **Not spam** to reverse the
   change.

## File attachments into workspaces

Open a thread that has attachments. Under **File the attachments**, each one
has a suggested workspace, folder and file name, with the reason. Nothing is
filed until you say so.

- Select **Accept** to file one, or **Accept all** to file every suggestion
  in the thread.
- Select **Change** to choose another workspace, folder or name, then
  **File here**. The next mail from that sender is suggested for the place
  you chose.
- Select **Open file** to see what was filed. The mail stays in the inbox
  with its link to the file, and the file's first version names the subject
  and sender.

After you file something from a sender, you can turn on **File mail from
this address without asking**. Later mail from that sender is then filed in
the same place, under your access. This only happens for mail that passes
the sender's own DKIM or DMARC check and is not marked as spam; other mail
still waits for you. Filing stops if you can no longer add files to the
workspace. Turn the switch off to stop it.

Suggestions use the attachment's file name, type and sender, plus your
workspace and folder names. They do not read the subject or the text of the
mail, and Tedix does not open links while suggesting, so instructions
written in a mail do not change them. Pictures pasted into a signature are
skipped. You need access to add files in a workspace to file into it.

A tedi can also suggest places for attachments in its own mailbox, using
`propose_tedi_email_filing`. It cannot file them; that takes a signed-in
person.

To try this with sample data, run `bun run --cwd apps/os dev`, open a tedi
under **Team**, then **Email**.

This inbox belongs to the tedi. For your own requests and updates, see
[the Tedix Inbox](./inbox.md).
