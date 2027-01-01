# Team vote

Ask a question with 2 to 6 options, pick who may vote and when it closes, and
choose before starting whether names are shown. Voters pick one option and can
change it until the vote closes. Closed votes are listed under **Decisions**
with their numbers.

The voter list is the people the asker picks from your organization. Each of
them also needs access to this app. The person who asked, or a workspace admin,
can close a vote early; with hidden names, only after everyone has voted.

With hidden names and fewer than 3 voters, or fewer than 3 ballots at close, the
counts can show who chose what. The app says so and does not block the vote.

The screens use `settings.translations.de` for a German viewer and
`settings.copy` otherwise.

The workspace agent and named tedis can discover `list` and `prepare` through
`list_os_app_operations` and `invoke_os_app_operation`. `prepare` saves a
draft; a person picks the voters and starts it. There is no agent operation to
start, vote or close.

## Who can see names

- **Names shown:** everyone who can open the app sees who chose what.
- **Names hidden:** no app method or screen says who chose what, including for
  owners. Counts appear after the vote closes. Closing deletes the record of
  each person's choice.

Choices are kept in the app's SQL storage, which the **Data** tab does not list,
and `privateCallData` keeps them out of run records. Keep both. While a hidden
vote is open, its choices are stored so they can be changed, so someone who can
edit this app's code could reveal them.

A vote closes at its deadline the next time anyone opens or uses the app.
