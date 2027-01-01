---
sidebar:
  order: 37
title: "Files"
topic: "Platform"
resource_type: guide
description: "What lands in Files, how to open, edit, version, share and export a document, sheet or slide, and how an agent's changes appear."
summary: "A member's guide to the Files page: the documents, sheets, slides and apps your organization keeps, their versions, sharing and export"
read_when:
  - Finding a document, sheet or slide that a person or agent made
  - Editing, versioning, sharing or exporting a file in Tedix OS
  - Checking what an agent changed in a file and who can see it
visibility: public
---

# Files

Files is the library for things your team makes in Tedix OS. It lists the
documents, sheets and slides that people and agents create, with their
versions, sharing and export. Open **Files** in the sidebar to see them.

Files shows what you may see: the files you made, the files shared with
your team, and files in workspaces you can open. Each file belongs to a
[workspace](./workspaces.md) unless it was saved outside one.

## What lands in Files

- **Documents** (text you write and revise), **Sheets** and **Slides**.
  Agents and people create them the same way.
- **Videos**, which you can open and export as PDF or PNG.
- **Apps**, which are small tools built for a workspace. They are listed
  with the files, under the Apps filter.
- **Archived** files, which you can restore.

Each file shows its type, its title, when it changed, and who made it. A
card says **Created by you**, **Shared by a teammate**, **Shared by an
agent**, **Shared by a tedi** or **Shared by automation**. A tedi is a
named agent that belongs to your organization.

## Find a file

On the Files page:

- Use the type filters across the top: **All**, **Documents**, **Sheets**,
  **Slides**, **Apps** and **Archived**. **PDFs**, **Images**, **Videos** and
  **Audio** appear once you have such a file. Each shows a count. An uploaded
  CSV or Excel file is under **Sheets**, a Word file under **Documents**.
- Use the scope menu to choose **Yours and shared**, **Created by you**
  or **Shared in team**.
- Use the sort menu to order files by **Last changed** or by **Name**.
- Type in **Search files** to find a file by its title or by words inside it.
  For uploaded files, see [which formats Quick search can read](./search.md#what-it-finds).
- Switch between **List view** and **Grid view** with the icons at the top right.

The **Files** panel of a workspace lists all its files. With more than 20 it
has its own search field.

## Move or archive several files

In a workspace's **Files** panel, open a file's menu and choose **Select**,
then choose the other files. **Select all** takes every file in the list, so
you can search first and select what was found. The bar above the list moves the
files to a folder or another workspace, or archives them. On a computer you can
also select with ⌘-click, Ctrl-click or Shift-click.

After you move or archive files, **Undo** is offered for ten seconds. It puts
each file back where it was. After that, move a file back from its menu, or
restore it from **Archived**.

## Open and edit a file

Select a file to open it in its workspace, ready to edit. Changes are saved as
you work, and each save makes a new version. A workspace that is view-only for
you hides the edit actions.

If the connection drops, keep typing. The editor says you are offline, keeps
your changes in the browser, and saves them when you are back online. They are
still there if you close the tab and open the file again in the same browser.
Signing out removes changes that were not saved.

An upload that loses the connection shows **Waiting for connection…** and goes
on by itself when you are back online, without making a second copy. The same
happens to a file you add to a chat message. Keep the page open until it is
done: closing it asks you first, because the browser cannot pick the file again
for you. In Tedix Desktop, closing does not ask.

Several people can edit the same document, sheet or presentation at once. You
see each person's name at their place in the file, and **Undo** only takes back
your own changes. If someone replaces your cell or deletes the row you were
typing in, a notice offers **Put mine back**. If a file is moved to a workspace
you can't open while you type, a notice lets you copy your last words.

In a long document, select **Headings** in the toolbar to see its headings and
jump to one. To move a whole section, point at its heading, select the handle
beside it and choose **Move section up** or **Move section down**. Everything
under the heading moves with it.

To only read a file, open its **More actions** menu and choose **View
read-only**. That page also shows its type, version, when it last changed and
any note on the version, and it is where you export or present the file. A file
outside a workspace always opens there.

To make a new file, select **New** on the Files page and choose **Doc**,
**Sheet**, **Slides**, **Browse templates** or **Document from a template**.

You can upload from the Files page or from a workspace:

- **On the Files page**, choose **New → Upload** and pick one file. Choose the
  workspace it belongs to, then **Upload and open**. This takes Office files
  (`.docx`, `.xlsx`, `.pptx`), PDFs, text, images, audio and video, up to
  200 MiB.
- **In a workspace**, choose **New → Upload** in its **Files** panel. You can
  choose or drop several files at once. A file that could not be uploaded stays
  listed with the reason, and **Retry** tries it again.

To bring in a folder with everything in it, choose **New → Upload folder** on a
computer, or drop the folder on the **Files** panel. Each file goes into the same
folder in Tedix. Empty and hidden folders are left out.

To rename a file, open its **More actions** menu and choose **Rename**.
Titles can be up to 120 characters. A new title shows to every member who
can see the file.

## Edit a Word, Excel or PowerPoint file

An uploaded Office file opens as a preview. To work on it in Tedix, choose
**Make an editable copy**. A Word file becomes a document, an Excel file a
sheet and a PowerPoint file slides, with the same name. The upload stays as it
is.

An editable PowerPoint copy keeps the positions of text boxes, basic shapes,
lines, pictures, tables and supported charts. It keeps basic text formatting,
including bold and nested bullets. If Tedix can't read a slide's layout, it
uses a title and list. Before copying, Tedix tells you when content can't be
placed or exceeds the copy limits.
Effects such as animations, gradients and curved connectors may change.

The Excel preview and editable copy show text colors and solid cell fills,
even on empty cells. The copy also keeps custom font sizes, column widths,
row heights, and filters that let you choose which values to show. Export the
sheet to Excel to keep those settings and the rows hidden by the filter. Tedix
tells you before copying if it cannot keep a filter, such as a Top 10 or color
filter.

A filter hides rows for everyone who has the sheet open. Below the sheet you
see how many rows show, such as **34 of 80 rows**, with **Show all** to clear
it. Totals of selected cells, copying, filling and clearing leave hidden rows
out. To list what to reorder, open the filter on the minimum column, choose
**More than…** and pick the stock column.

Merged Excel cells appear separate in Tedix. Exporting to Excel restores the
merge if it fits in the copy and the covered cells are still empty. Inserting
or deleting rows or columns inside a merge removes it.

An editable copy also keeps rows, columns and sheets hidden. Use a row,
column or sheet tab menu to hide them yourself, and use the marker next to
the gap or tab list to show them again. Formulas still use hidden cells.
Read-only links, print, PDF, HTML and CSV leave them out. Excel downloads
keep the hidden data in the file, where someone can show it again.
Results in visible cells still appear, even if their formulas use hidden cells.

When an Excel formula uses a name for cells or a fixed value, the editable copy
puts those cells or that value directly in the formula. If a name points to
another file or uses a formula of its own, Tedix tells you how many formulas
will keep their last saved values instead of recalculating.

If the Word file has tracked changes, the copy keeps them as suggested changes
that you accept or refuse, each under the name it has in the file. This also
works the other way: a Word export of a document with open suggestions has them
as tracked changes. Tedix tells you when a file has changes it cannot keep, such
as merged cells; decide on those in Word first. Word cannot track that a checkbox
was ticked, so an export shows it as it was.

Web and email links in a Word file stay clickable in the editable copy and
in the next Word download, including links in tables and lists. Links to
places in the file or to unsupported addresses, such as local files, come
across as plain text. Tedix tells you how many of these links it leaves out.

Text hidden in Word and shapes hidden in PowerPoint stay out of the preview and
the copy. The uploaded file still has them. Text from a Word text box follows
the paragraph next to it.

Before you make a copy, Tedix lists what it leaves out or changes in that
file. The list is above **Make an editable copy**. For example:

- **Word:** an equation becomes plain text on one line, such as `3/4`. A total
  or date that Word updates by itself keeps its last value. Tables keep their
  text, but not their colors, borders and column widths. Headings follow
  Tedix's own colors, sizes and spacing.
- **Excel:** comments, pictures and diagonal borders stay out of the copy.
  A cell keeps its font and its top, bottom, left and right borders in the
  preview, in the editable sheet and in the Excel download. A device without
  the font shows a fallback. Some dashed border patterns look simpler on
  screen and keep their original style in the download. To change the font or
  add or remove borders, select cells and use **Font** or **Borders** in the
  sheet toolbar. On a narrow screen, open **More actions** then
  **Formatting options**.
- **PowerPoint:** comments stay out of the copy, and an equation becomes plain
  text. Tables take Tedix's own font, colors and borders.

The copy of a Word file keeps its fonts, also in the next Word download. A
device that doesn't have a font shows a similar one. Open comments from a Word
review come along where Tedix can match them to the text.

The first picture and visible text in the Word header on page one become the
copy’s letterhead. The letterhead appears in the Tedix document, in PDF and
in Word exports. Header page numbers and hidden text stay out. Tedix tells
you if it leaves out other headers, watermarks or part of the letterhead.

A Word file with only landscape pages keeps landscape in its editable copy,
PDF and Word exports. If the file mixes portrait and landscape, Tedix tells
you before copying that all pages in the copy will be portrait.

A PowerPoint copy keeps web and email links on the words they belong to,
including several links in one text box. Links on a whole box, shape or
picture still apply to the whole element. To add a link to words in the
slide editor, type `[words](https://example.com)`. The links work when
presenting, in the read-only view, and in PDF and PowerPoint exports.
Tedix lists omitted links, comments, SmartArt drawings, video and sound
before you copy. SmartArt text comes along as slide text.

## Edit a Markdown or text file

Open an uploaded `.md`, `.markdown` or `.txt` file and choose **Make an
editable copy**. The copy opens in the same pane, and the upload stays as it
is. Markdown headings, lists, checkboxes, tables, quotes, code, links and bold
become document formatting. In a `.txt` file, every line stays as written,
including a line that starts with `#`.

Picture references stay as text in the copy. Tedix doesn’t load pictures from
other sites. The copy uses the whole file, even when the preview shows only
the start. If the file is too large for one document, split it and upload the
smaller files.

## Open links in a sheet

Select a linked cell to see its address and choose **Open**. You can also
hold Command on Mac or Ctrl on Windows and click the cell. Right-click a
cell to add, change or remove its link.

A cell containing only a web or email address becomes a link. To use your
own label, enter `=HYPERLINK("https://example.com","Offer")`. You can open
links in a read-only sheet too. Excel copies and downloads keep links,
including links that jump to another cell in the same workbook.

## Give sheet cells a list of choices

Select the cells, then choose **More → List of choices…**. Enter choices
separated by commas, such as `Open, Waiting, Done`. You can enter up to 100
choices, using at most 255 characters including the commas. Select the cells
again to change the list or choose **Remove list of choices**.

Click the arrow in a cell, or select the cell and press **Alt+Down** (Option+Down
on a Mac). Use the arrow keys and Enter to choose, or Escape to close the
list. You can clear the cell, but typing a value outside the list is refused.
Excel downloads keep these lists. Editable copies of Excel files keep lists
whose choices are typed directly; Tedix tells you when other cell rules are
left out, including lists that read their choices from other cells.

## Comment on a file

Choose what the comment is about:

- **Document:** select some text, then choose **Comment**.
- **Sheet:** select a cell or several cells, right-click and choose
  **Comment**. On a phone, open **Comments** in the toolbar and choose **+**.
- **Presentation:** open a slide, or select something on it while you edit.
  Then open **Comments** in the toolbar and choose **+**.

You can also press ⌘⌥M on a Mac, or Ctrl+Alt+M. Write your comment and type
**@** to name a teammate or a tedi. A person you name finds the comment in
their [Inbox](./notifications.md). They must be able to open the workspace; if
they cannot, and the file is not shared with them to comment or edit, Tedix
tells you so.

A tedi you name answers under your comment. Until then the comment says it was
asked, and if its run could not start, the answer says so. In a document you can
ask it for a change. A tedi that may edit the file puts the change in the text
as suggestions under its own name and says so in the thread; one that may only
read says what it would change. Accept or refuse each suggestion as you would a
teammate's.

Commented text is marked, a commented cell has a corner, and a slide has a
pin. Select **Comments** in the toolbar to read the comments beside the file.
On a phone they open below it. You can answer a comment, and everyone who
wrote in it hears about your answer. The person who made the file hears about
every new comment on it. When it is settled, choose **Resolve**. Find it again
under **Resolved**, where you can **Reopen** it. You can delete your own
comments, but the first comment only while nobody else has answered it.

A comment stays with what it is about while people type, when you move a
section or a slide, when you insert, delete or sort rows, and after you
restore an earlier version. If the text, cells or slide are deleted, the
comment stays in the list and shows what they last said. It shows the same
when Tedix cannot tell for certain where the cells went, such as after one of
several equal rows is deleted.

Everyone who can open the file in its workspace sees its comments, and so do
people you share the file with as **Can comment** or **Can edit**. People
with an organization role that can only read cannot write or resolve them.
Comments stay out of read-only links, print and standard exports. To include
open comments in a Word download, choose **Word with comments**.

## Color cells by their value

In a sheet, select the cells, choose **More actions** in the toolbar and then
**Color cells by value…**. Choose when a cell gets a color, for example when it
is less than 0, contains a word, or is a date before today, and which color.
To find duplicates, choose **is repeated** and use cells in one column.
To find the same person on the same day, use the name cells and enter the
date column under **Match column (optional)**. The rule skips rows with an
empty value in either column and colors only the selected column.
With only one cell selected, the rule covers its whole column. The colors follow
the values as they change, and the rules move along when you insert or delete
rows and columns. Where two rules match, the first in the list wins.

The colors show in print, PDF and Excel. Rules from an Excel file stay in the
editable copy when they compare with a fixed value or use a repeated-value rule
exported by Tedix. Tedix tells you when a file has rules it cannot keep, such as
color scales or data bars. Agents can add rules too.

## Add a table of contents

Type `/table of contents` in a document, or choose **Table of contents** from
the toolbar's menu. It lists the headings of levels 1 to 3 and follows them
as they change, so there is nothing to update. Select an entry to go to its
heading. Agents can add one too.

In a PDF and in print, each entry has its page number; a document with a table
of contents prints on A4. In a Word export it is Word's own table of contents.
Word asks to update it when you open the file, and fills in the page numbers.
A table of contents in a Word file stays one when you make an editable copy.

## Give documents your company's look

Open a document, select **Aa** in the toolbar and choose **Company look and
templates…**. Set the logo and address for the top of the first page, up to
three columns for the foot of every page, such as address, bank and register
details, and the fonts, colors, sizes and margins. The text of the document
stays as it is.

Give the look a name and choose **Save look** to keep it in the workspace.
Anyone who can edit there can then choose it for another document, new or old.
A document keeps its own copy of the look. When you change a saved look, the
offers you already sent stay as they were; choose the look again to update one.

The look shows on screen, in print, in a PDF and in Word. In Word the letterhead
and the foot are Word's own header and footer, and the headings are its styles.
A document with a letterhead is always shown on white paper.
In **Company look → Page**, choose **Portrait** or **Landscape** for the
whole document. You can also ask an agent to change the page orientation.

## Write from a template

A template is a document with fields to fill in. Type `/field`, choose **Field**
or **Date field**, and write its name. You can also type a field in full:
`{{Total}}`. The part after a line sets what is asked for: `{{Offer date|date}}`,
`{{Total|number}}`, or `{{Address|lines}}` for several lines. Use the same name
twice and it is asked for once.

You then see only the field's name, marked. Click it and type to fill it in.
Agents read the full form.

You can also type `{{Offer number}}` in the page footer. When you make a
document from that template, the form asks for the offer number and puts your
answer in the footer.

Choose **Aa**, then **Company look and templates…**. Give the template a name
and choose **Save template**. To use it, choose **New**, **Document from a
template**, and pick it from the list. It asks for each field and for the look.
A field you leave empty stays marked in the document. Print and PDF show just
its name. In Word, an empty field shows its name in a box you can type into.
Make an editable copy of the Word file and empty fields come back as fields.
Anything you typed over a field in Word comes back as ordinary text.

Looks and templates are files of the workspace, marked **Look** and
**Template** in its **Files** panel. Open one to change it, or archive it to
stop offering it.

Ask an agent for an offer or a letter, and it uses the template and look that
fit, and fills in the fields it knows.

## Caption and align a picture

Select a picture in a document. The bar above it aligns the picture left,
center or right. **Caption** adds a line under it for what it shows, or goes
to the one it has. A picture and its caption stay on the same page in a PDF and
in print. Word files keep captions and alignment in both directions.

## Change the size of text, and raise or lower it

Select text in a document and choose a size in the toolbar. It changes the
selected text only; headings and other text keep the size of their style. The
toolbar's menu also has **Superscript** and **Subscript**, such as for m² or
H₂O, and **Clear formatting**, which gives the text the look of its style again
and keeps links. Word files keep sizes and raised or lowered text in both
directions.

Word text colors, highlights, quotes, nested bullets, numbered sub-lists
and supported inline pictures in table cells stay in the copy and in Word
exports. Built-in Word styles such as **List Bullet 2** and **List Number 2**
nest under the preceding list item, including styles based on them. Numbered
lists use Tedix’s numbering style; some custom list labels and lists inside
table cells are kept as text.

## Suggest changes to a document

Choose **Suggest** in the toolbar of a document. While it says **Suggesting**,
what you type is underlined and what you delete is crossed out, in your color
and with your name. Words you format, such as in bold, get a dotted line, and a
line you turn into a heading or a list gets one beside it. A paragraph you move
is one suggestion. The text itself stays as it was until someone accepts the
change. Choose **Suggesting** to edit directly again.

Select a suggestion to see who made it, then choose **Accept** or **Refuse**.
The number of open suggestions in the toolbar takes you to the next one, and
from there **Accept all** and **Refuse all** settle them together. Undo brings
a settled suggestion back.

Everyone who can edit the document can suggest, accept and refuse, also at the
same time. Lists work too: turning lines into a list or back, moving an item in
or out, and ticking a checkbox. So do table rows and columns, and the size and
place of a picture. Some changes cannot be suggested yet, such as merging cells
or deleting across them. Switch off **Suggesting** to make them directly.

Someone you share the document with as **Can comment** can suggest changes too,
and take back their own. They cannot change the text, settle suggestions, or
touch what others suggested. When somebody else starts to suggest changes in a
document you made, you get one notice in your **Inbox**, not one for each edit.

Open suggestions are not part of the text. Read-only links, print, search and
exports show the document as it is without them. Only a Word export has them, as
tracked changes.

## Get a document signed off by several people

For a document that needs a yes from two or more people in order, such as a
contract draft or a price list, use the **Sign-off** app. It is a starter that
your organization adds to **New → App**. It creates a document: paste your
draft or price list into it. A builder can instead connect a document the
workspace already has to the app's `signoff_document` slot. One installation
covers one document.

1. The person who made the document, or a workspace administrator, opens the
   app, chooses two to five people in order and selects **Start sign-off**.
   Only people who can already open the document in that workspace are listed.
   The app grants nobody any access.
2. The first person gets a mention on the document in their **Inbox**. They
   open the app, read the saved version and choose **Approve** or **Ask for
   changes** with a reason. The next person is asked only after a yes.
3. A change request stops the order and shows its reason. The owner can start
   again.

The app shows the version, each answer and whose turn it is beside the
document, or above it on a phone. If the text changes, nobody can answer the
older version: the app says that the answers belong to it and asks whether to
start again. Earlier sign-offs stay in the app.

Agents can read the state but cannot choose people or answer. A sign-off does
not lock or publish the file, and it is not an electronic signature. The app
works with Tedix documents made of text and tables; it refuses uploaded files,
pictures and documents with protected sources.

## See which source applies

In a workspace's **Files** panel and on saved workspace files attached to
chat, choose a source status such as **Source replaced** or **Source unclear**
to read why. The evidence links open the versions that contain the statements.
You can still open the old file in Files. A new version of the same file
continues to use **Version history**.

To declare which separate upload applies, put these lines near the start of
the file's readable text. Use the exact workspace file title after
`Replaces:` or, in the older file, after `Replaced by:`. Give related files
the same `Source series:` so Tedix can flag competing dates.

```text
Source series: Coastline price list
Effective from: 2027-01-01
Valid through: 2027-12-31
Replaces: Coastline price list 2026.txt
```

Dates use YYYY-MM-DD and are evaluated in UTC. The end date is inclusive.
Leave the end date out when the source gives none. A missing effective date
or conflicting declarations can show **Source unclear**. A file without
readable declarations may have no status. These labels reflect what files
state and do not verify the claims. Workspace agents can read the same
quotes and saved versions.

## Versions

Every save of a document, sheet or slide is a version. Older versions stay
readable.

To see them, open the file and choose **Version history** from the file's
menu. The list shows each version with its time, and marks the current one
with a **Current** badge. Each version also names who made it. Work you asked
the workspace agent for reads **You, through the workspace agent**. Select a
version to see **Changes from the current version**, which lists the changed
parts. In a document, the unchanged text in between is folded away; select it
to read it.

In a sheet, a version also shows **Changed in this version**: each cell with
its old and new value, and who saved it when. Use **Older** and **Newer** to
step through the versions, for example to find a wrong number from yesterday.

To go back to an earlier version, choose **Restore this version** and
confirm. Restoring does not delete anything. The old content is saved as a
new version, with the note **Restored version** and its number. You can
return to the newest version the same way.

## Share a file

Select **Share this file** in the workspace, or **Share…** in the file's
menu. Open from a workspace, the window lists **Who has access** now, before
you change anything.

To share with one person, enter their name or email address, choose what they
may do, and select **Share**. They are added to that list, where you can change
what they may do or select **Remove**. If they have the file open, it follows
the change within a few seconds.

To give a link to more people, choose who can open it, then **Create link**.
Nothing changes until you create it:

- **Only people you invite**: they sign in with the email address you add.
- **People in** your organization: they sign in with their organization account.
- **Anyone with the link**: anyone with the address can open it, without
  signing in. Use this only for content that is safe to show outside your
  organization.

A link lets people read the file. With **Only people you invite**, you can also
choose what each person may do, next to their name:

- **Can view**: read the file. Everyone starts here.
- **Can comment**: read the file, and write and answer comments.
- **Can edit**: change the file, and comment.

**Can comment** and **Can edit** are for people in your organization, on a link
that shows the latest version. They cover this one document, sheet or
presentation. The rest of your workspace stays closed to them. You can change
someone's level at any time. Links for everyone in the organization and public
links stay read-only.

Under **More options** you can also choose:

- **Link shows**: the **Latest version**, which follows later saves, or
  **This version**, which stays on the version you have now.
- A **note** that everyone who opens the link sees, and an optional
  **expiry date**.

### End date and password for a public link

When you choose **Anyone with the link** for a file, the end date and password
are shown before you create the link. The end date starts at 30 days. Clear it
to keep the link on until you turn it off. After that date the link stops
opening.

A password is optional and at least 6 characters long. Send it separately from
the link. Tedix does not keep the password itself, so nobody can read it back:
you can replace or remove it, but not look it up. A visitor gets 10 tries that fail
in 15 minutes, and all visitors of one link get 100 together; after that the
page asks them to wait.

Before the password is entered, after a wrong one and after the end date, the
page does not name the file. The address of a link with an end date or a
password leaves the file name out too, and link previews in chat apps show a
general card.

To change the end date or password later, open **Link options** and choose
**Edit settings**. Changing settings of a live link is for organization admins
and whoever runs the private workspace. Setting a new password closes pages
that already have the file open. An agent never takes a password: type it in
this window.

Links made before keep working as they were.

### See and end your public links

In **Files**, select **Public links**. The list shows every file link you made
that anyone with the address can still open, with its end date, whether it has
a password and when it was last opened. Select one or more and choose **End
links**. Those links are turned off; you can turn one back on from the file's
Share window. An agent connected to Tedix with read access to files can list
your public links too.

To stop a link, open **Link options** (the … button next to the address) and
choose **Turn off link**. Pages that show the file or app close within a few
seconds, and the link's visitors read that it no longer opens. You can turn the
same address back on later.

Organization admins, and whoever runs a private workspace, can also see how a
link has been used. With **Only people you invite**, the window lists who
opened it and when. With **Anyone with the link** or **People in** your
organization, it shows how many times the link was opened and when last; for
your organization it also names the colleagues. Tedix can't name anyone who
opens a public link, because nobody signs in. Your own **Preview what people
see** is not counted. The same answer is available from the workspace's chat.

You can also ask in the workspace's chat, for example **Share the launch brief
with Kai so they can comment** or **Stop sharing this with Kai**. It works for a
file, an app and a folder, and for people in your organization. The agent acts
with your access. If more than one person fits the name, it asks which one you
mean. Before it takes someone's access away, it asks you to confirm.

To share a whole folder, open its **…** menu in the workspace's **Files** panel
and choose **Share folder…**. Select **Create link**, then add people by email.
They can read every file in the folder and in the folders inside it, and any
file you put there later. They see nothing else of the workspace. Files that
hold data from connected accounts stay hidden, and the page says how many. A
shared folder shows a people icon in the panel. The link follows the folder
when you rename it, and stops for good when you delete the folder.

A file that anyone with the link can open shows a globe and **Public link**
on its **Share this file** button, and **Public link** on its card in Files.

When someone in your organization shares a file, folder, app or workspace with
you by name, it appears in your **Inbox** until you open it. Files, folders and
apps stay in
**Shared with you** at the top of **Files**, and in search, for as long as the
link is on and you are invited. You do not need to keep the link.

If a colleague's invited-only link or private workspace does not open for you,
select **Ask for access**. If you can read or comment on a file and need to
change it, select **Ask to edit**. The request goes to the one person who can decide:
the workspace's owner, or the admin who made the link. In a workspace where you
have "Can use", select **Ask for "Can build"** to ask for more. The answer comes
to your **Inbox**.

Copy the link after you create it. To stop sharing, **turn off** the link.
Its address is kept, so you can turn it back on. **Delete link** removes it
for good, and that cannot be undone.

Share links use `/s/<publicId>` on your organization's Tedix OS host. If an
old API-host link no longer opens, ask the sender for the current link.

## Skip slides while presenting

To keep a backup slide out of a presentation, select it in the slide list
while editing, then choose **Slide → Skip slide**. You can select several slides
and skip them together. Skipped slides stay in the file; choose **Show slide**
to put them back in the presentation. If you start presenting from a skipped
slide, that slide opens first, then the controls pass over skipped slides.
Print and PDF leave skipped slides out. PowerPoint keeps them as hidden slides,
and making an editable Tedix copy of a PowerPoint file keeps that setting.

Select a text box, shape or picture and enter an `http`, `https` or `mailto`
address in **Link address** in the element panel. Clear the field to remove
the link. The whole element opens the address when presenting, in a
read-only link and in exported PDF or PowerPoint files.

## Export a file

Open the file. In a document or slides, open **More** in the toolbar and choose
a format. In a sheet, choose **Download**. The formats depend on the type:

| File type | Formats                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| Document  | PDF, PNG, Word (.docx), Markdown (.md), HTML, and PDF with title and revision                                        |
| Sheet     | PDF, PNG, Excel (.xlsx), CSV (all sheets), one CSV per sheet when there are several, and PDF with title and revision |
| Slides    | PDF, PNG, PowerPoint (.pptx), HTML                                                                                   |
| Video     | PDF, PNG                                                                                                             |

Choose **Word with comments** only when you want the reader to see your open
comments and replies. The download reports how many threads it included and
how many it skipped because it could not place them on the text. If you upload
the Word file and make an editable copy, its open comments come with it.
A standard Word download leaves comments out.

When a drive is connected to your account, the Export menu also lists it.
Choosing it saves a copy of a document, sheet or slide to that drive in its
office format: Word for documents, Excel for sheets and PowerPoint for slides.

The export is a copy at that moment. Later changes to the file do not
change a download you already have.

## Read files from the command line

You can read a workspace's documents, sheets and slides from a terminal with
the Tedix command-line tool. This is useful when you want a file's text in a
script, or want to hand it to an agent without opening Tedix OS.

List the files in a workspace:

```sh
tedix output list --workspace <id> [--kind document|sheet|presentation] [--json]
```

This shows each file's title, type, current version and last change. Use
`--kind` to list only documents, sheets or slides. Use `-w <profile>` before
the command to choose a login profile.

Print one file:

```sh
tedix output show <id> [--format md|csv|json] [--revision <n>] [--sheet <name|n>]
```

- **Default format:** a document prints as Markdown and a sheet prints as CSV
  of its first tab. Slides print as JSON.
- **Other tabs:** add `--sheet <name|n>` to print a different tab as CSV, by
  name or by position (1 is the first tab). When a sheet has more than one tab
  and you do not pick one, the command prints a note on stderr saying which
  tab it showed.
- **Older versions:** the command prints the latest saved version. Add
  `--revision <n>` to print an older one. Version numbers are the ones shown
  in **Version history**.
- **JSON:** `--format json` prints the full saved version, and it includes
  every sheet tab. Use it when the first tab is not enough.
- **Other formats:** `--format md` works only for documents and `--format csv`
  only for sheets. Any other pairing stops with an error that points you to
  `--format json`.

## Other file actions

From a file's menu you can also:

- **Duplicate** the file. The copy opens right away.
- **Move to workspace…** to put the file in another workspace you can edit.
- **Archive** a file. It moves to **Archived** and leaves the main list.
- **Restore** an archived file, or **Delete permanently**, which removes it
  for good.

## Ask an agent to do it

You can ask the workspace chat agent, or a named tedi with access, for the
file actions on this page. Both act within your organization's access rules.

| Action                                                | Workspace chat agent                  | Named tedi                                               |
| ----------------------------------------------------- | ------------------------------------- | -------------------------------------------------------- |
| Create and edit documents, sheets and slides          | Yes                                   | Yes                                                      |
| Rename, duplicate, move, archive and restore          | Yes                                   | Yes                                                      |
| Put files in folders, rename or remove a folder, pin  | Yes; removing a folder asks you first | Yes, except removing a folder, which needs your approval |
| Read earlier versions and restore one                 | Yes                                   | Yes                                                      |
| Read, answer and resolve comments on a file           | Yes, under your name                  | Yes, under its own name                                  |
| Export                                                | Yes, and gives you a download link    | Makes the export; you download it in OS                  |
| Save a file you attached to a workspace chat to Files | Yes                                   | No: ask in the workspace chat                            |
| Delete permanently                                    | Asks you first; needs an admin        | No                                                       |
| Sign in to or connect an account                      | No: this step is yours                | No: this step is yours                                   |

A folder exists only while a file is in it, so filing a file creates the
folder. Removing a folder keeps its files and moves them to the main Files list.
The chat cannot confirm the list of links that still use a file, so if a
permanent delete is refused for that reason, finish it from the file's menu.

## How an agent's changes appear

An agent can create files and change them in a workspace's chat, or when a
skill runs. Its changes show in Files the same way a person's do:

- **Each save is a version.** The agent's change appears as a new version,
  with its revision note. Open **Version history** to see what changed.
- **The file records who made it.** The file's details show **Made by**, the
  skill that made the change. **See how it was made** opens the run, so you
  can read the steps.
- **The card says who shared it.** A file the agent created shows
  **Shared by an agent** or **Shared by a tedi**.
- **Review depends on the chat's approval mode.** In a workspace chat set to
  ask first, an agent's change to a document, sheet or slide waits as a
  review card in the conversation until someone approves it. In Auto, the
  change is saved directly. Either way, you can restore an earlier version.
- **The card for a sheet says what changes.** It names each changed cell, and
  says in words what a filter will show and whether rows are deleted. If there
  are more changes than fit, it says how many and opens the full list.
- **A change to a document waits in the document too.** You see it there as
  suggestions under the agent's name, next to the text it would change. Accept
  or refuse all of it on the card in the chat, or go through it in the document
  one by one. The card shows what is still open, and once nothing is, it
  closes and lists what was accepted and refused. **Undo** in the document
  brings a suggestion back to decide there. Other people can keep writing meanwhile. If the document is
  shared outside its workspace, or suggestions cannot show the change, such as
  a new table column, only the card in the chat shows it.
- **The workspace Activity view lists recent file changes.** It is not a full
  log of everything an agent did. Open the conversation to see every step
  and approval.

If an agent's change is not what you wanted, open **Version history**, pick
the version you want and choose **Restore this version**. Then ask the agent for the
change you need, or edit the file yourself.

## Limits

- Files you cannot access do not appear for you.
- Archived files stay out of the main list until you restore them.
- An agent or a link cannot change a file unless its workspace and approval
  settings allow it. See [Workspaces](./workspaces.md) for approval modes.
- A deleted or permanently removed file cannot be recovered from Tedix.
  Restore a version or an archived file first if you may need it again.

## Related guides

- [Keep chats, files and apps together in a workspace](./workspaces.md)
- [What an agent may do and who approves](./workers-and-governance.md)
- [Look up Tedix terms](./concepts.md)
