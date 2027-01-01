---
title: "Install and manage apps"
topic: "Platform"
resource_type: guide
description: "Find an app for your organization, connect an account, and review or change what the app can do."
summary: "A member’s guide to the app catalog, installed apps, accounts and tool permissions"
read_when:
  - Installing an app or connecting a provider account
  - Reviewing an installed app’s tools, changing its settings or removing it
  - Collecting requests from people who have no Tedix account
visibility: public
---

# Install and manage apps

Open **Apps** in the Tedix OS sidebar. **Installed apps** (`/apps`) lists the
apps in the organization you’re viewing. Installation adds the app for that
organization; connecting an account gives it access to a provider such as Notion.

## Find and install an app

1. Check the organization name in the sidebar, then select **Browse apps**
   (`/explore/apps`). Apps under **Ready to add** work today. Search by name or
   narrow the full list with **All categories**. **No sign-in required** shows
   only the apps that work without an account.
2. Open the app’s listing and check the publisher and description. An app
   marked **Not available yet** cannot be added so far. If the listing
   includes a **Tools** tab, you can preview its tools.
3. Select **Add app**, check the app’s name, then confirm with **Add app**.
   If the app needs an account, choose **Connect your account** to continue.

## Connect an account

1. On **Installed apps**, select **Needs setup** to find apps waiting for an
   account. Choose **Connect** beside the app. The list shows what Tedix last
   recorded about each account; **Not checked** means nothing is recorded yet.
   Open the app to check its account now.
2. Check whose account you’re connecting. The **Only you** tab is for your
   personal connection. Use the **Organization** tab if you’re authorized to
   connect a shared account. Then select **Continue**.
3. Follow the provider’s setup prompts. If asked to sign in, check the account
   and review the requested permissions before granting access. Return to
   **Installed apps** and open the app by name. **Overview → App lifecycle**
   shows the account status and whether the app’s requirements are met.

## Collect requests with a form

A **Request form** lets customers or colleagues send a request, such as a
repair or a design job, without a Tedix account. Each request becomes a row in
a sheet, with who sent it and when.

1. Open a workspace, choose **New → App**, and find **Request form**. Under
   **Answers go to**, pick **A new sheet** or a sheet you already use as a task
   list, then choose **Add** next to **Request form**. A sheet you pick keeps its columns
   and rows. Tedix adds the columns it needs as requests arrive.
2. Change the title, introduction and questions (up to 10). **Ask for a sheet
   column** turns one of the sheet's columns into a question. Choose **Save
   form**.
3. Choose **Open form**. A new form is closed until you do this.
4. Use **Share** on the app and choose **Anyone with the link**. Share the app,
   not the workspace: a workspace link would also show the sheet.

Senders enter their name, which Tedix records as they typed it without checking
it. They see only your questions, never the sheet or anyone else's request. A
request normally reaches the sheet within a few seconds, using the access of
the person who set up the app. If it can't, open the form's setup screen to see
how many are waiting and send them again.

Each answer can be up to 2,000 characters. A form takes 3 requests per visit
and 30 in total in any 10 minutes; senders past that are asked to try later.
Someone determined can use up the form's total for a while, so close the form
or turn the link off if that happens. Choose **Close form** at any time to stop
new requests. The link then says the form is closed.

Requests go to sheets. A form does not create tasks in **Work**. Local Tedix
(`bun run-local`) has no **Share** button, because only your computer can reach
it.

## Book a room or equipment

Use **Bookings** when a team shares a meeting room, a van or a camera. Open a
workspace, choose **New → App**, then **Add** next to **Bookings**.

1. Choose **Manage things**, type a name such as **Van** and choose **Add a
   thing**. To limit who may book it, tick those people first, or later and
   choose **Save**. With nobody ticked, everyone who can open the app can book
   it. Workspace admins (organization owners and admins, or the owner of a
   private workspace) manage the list and can always book.
2. Pick the thing, then choose the day and the times under **Book**. Tick
   **Repeat weekly** to book the same time for up to 26 weeks.
3. To give a time back, choose **Cancel booking** on your own booking. For a
   weekly booking you can cancel one week, or that week and the later ones. Only
   a workspace admin can cancel someone else's booking.

Two bookings of one thing can't overlap, even when two people choose **Book**
at the same moment: one gets the time and the other is told who has it. A
weekly booking is all or nothing. If any week is already taken, nothing is
booked and the message names those weeks.

The app shows a week, as columns when it has room and as rows in a narrower
pane. On a phone you see one day as a list. A booking stays
within one day, and times are the local time where the thing is, with no time
zone conversion. **Remove** deletes a thing together with its bookings, and
bookings older than a year are cleared.

You can ask the workspace agent or a tedi with access to the app what is free,
and to book or cancel for you. The booking is yours, under the same list of who
may book. An agent that isn't acting for a signed-in person can only read.

## See everything about one customer

Before a call, a **Customer page** collects what your team has on one
customer: the contact details from their sheet row, files and tasks that are
linked or name them, open questions and the last messages, each with its
source and date.

1. Keep one customer per row in a sheet, with a header row. Call the name
   column **Customer**, **Company** or **Name**.
2. In the workspace, ask the agent to "add a customer page for this sheet".
3. Open the app. Choose a customer from the list, or type a name and choose
   **Open page**.
4. To open the page from the sheet, choose **Copy link for the sheet** on the
   page and paste the link into that customer's row.

To link a file or a task to a customer, paste its address into a cell of their
row. It shows as **Linked**. A record that only has the same name shows as
**Possible match**. Choose **Confirm** or **Remove** once; the choice stays for
everyone who uses this workspace's page.

You see only what you can already open. A file in someone else's private
workspace is not listed or counted for you. **Open questions** are the
unanswered requests on these tasks that you were asked or that you asked. Chat
messages appear only for the signed-in person. **Last messages** also lists
messages sent through Tedix that name the customer.

The agent can prepare the same page for a call: "Prepare me for my call with
Harbor & Pine Cafe". It reads the page under its own access and cannot read
your chats.

To try it without an account, run `bun run-local --demo`, open the **Customer
page** app and choose **Harbor & Pine Cafe**.

## Vote on a question

Use a **Team vote** for a quick choice, such as a date or a supplier. Open a
workspace, choose **New → App**, then **Add** next to **Team vote**.

1. Choose **Ask a question**. Write the question and 2 to 6 options.
2. Check who may vote. The list shows people in your organization; each of them
   also needs access to the workspace app.
3. Set when the vote closes, and choose whether names are shown. With hidden
   names and fewer than 3 voters, the counts can show who chose what; the app
   says so before you start.
4. Choose **Start vote**. The question, voters and names setting are now fixed.

Each voter chooses one option and can change it until the vote closes. The vote
closes at the time you set. The person who asked, or a workspace admin, can
also choose **Close vote now**; with hidden names, only after everyone has
voted. A hidden vote that closes with fewer than 3 ballots says that the counts
can show who chose what. The result moves to **Decisions** with the winning option or
tie, the count for each option and how many people voted.

You can ask the workspace agent or a tedi with access to the app to prepare a
vote or read the results. It saves a draft. A person picks the voters and the
closing time and starts it. Agents cannot vote.

With hidden names, no screen or agent answer says who chose what, including for
owners. Counts appear only after the vote closes, and the app then deletes the
record of each person's choice. The app still shows who may vote and how many
have voted, and a unanimous result shows what everyone chose. The app's run
history shows who used it and when, not what they chose. While a vote is
open, the app's storage keeps each choice so it can be changed. Someone who can
edit the app could change its code to reveal choices, so use a separate vote
tool if you don't trust the people who can edit this one.

## Review tools and permissions

On the app’s **Tools** tab, read each tool’s description, required permissions
(called _scopes_) and **Safety** label. For example, **Can change data** and
**Can delete data** tell you different things about what a tool can do.
Listing a tool doesn’t give someone permission to use it: their connected
account and the permissions granted to their client still apply.

To check whether the service is reachable and how many tools it currently
offers, select **Test connection** on **Overview**. The count on **Installed
apps** is a listing, not a live test.

## Change settings or remove an app

- **Edit app details.** Open **Settings** and find **Details**. Change the
  **Name**, **Description** or **Visibility** under **App details**, then
  select **Save changes**. If editing is disabled, ask someone with the
  **Update apps** permission to make the change.
- **Choose who can find it.** **Available in Chat and connected AI clients**
  controls whether Chat and your other AI tools can find the app. Turning it off
  keeps the app installed and leaves its account connection in place.
- **Remove the app for everyone.** Open **Settings → Danger** and
  select **Delete app**. This permanently deletes the installed app and its
  associated tools, adapters, content and analytics. To proceed, type the app
  name exactly as shown and select **Delete forever**. If you only want to
  stop using your own provider account, manage it under **Accounts → Only
  you** instead.
