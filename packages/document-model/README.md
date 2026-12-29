# @tedix/document-model

What a Tedix document is made of, without a screen. The editor in `apps/os`,
the workspace's live room and the API use the same rules.

- `schema`: the parts a document can have, as a ProseMirror schema
  (`documentSchema()`) and as editor extensions.
- `steps`: several people editing one document at once, and the small steps
  that turn one copy of a document into another.
- `suggestions`: suggested changes. They live in the document as marks;
  `withoutSuggestions` is the text that is saved, exported and searched.
