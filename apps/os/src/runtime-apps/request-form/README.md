# Request form

Collects requests from people with or without a Tedix account. Every answer
becomes one row in the sheet bound to the `requests` slot.

- **Setup** (people who can build the app): title, introduction, up to 10
  questions, and Open or Close. A new form starts closed.
- **Sharing**: use the app's Share dialog, "Anyone with the link". Turning the
  link off, or closing the form, stops new requests. Share this app, not the
  whole workspace: a workspace link also shows the sheet.
- **Senders** only see the questions. The sheet is a private slot, so a share
  link cannot read it. Nothing returns another person's answer.
- **Delivery**: `submit` keeps the request in app storage; the
  `deliver-requests` trigger writes it to the sheet with the access of whoever
  saved the app. The Request ID column stops a retry from adding a second row.
  Opening the setup screen delivers anything still waiting.
- **Limits**: 10 questions, 2,000 characters an answer, 3 requests per visit
  and 30 per form in 10 minutes, 200 waiting requests.
