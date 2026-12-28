# @tedix/widget-i18n

Translations for the embedded tedi widget (`apps/widget`). `en.json`,
`de.json` and `es.json` carry the same keys. Nothing checks this, so add a new
key to every file; `catalog.ts` falls back to English for a missing one.

Add a language by copying `en.json`, translating every value, and registering
the file in `catalogs.ts`.

MIT; see `LICENSES/MIT.txt` in the repository.
