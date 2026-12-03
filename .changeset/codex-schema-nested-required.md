---
"@tedix/cli": patch
---

Fix every Codex runner failing at the start of a turn on 0.43.0 with "Invalid schema for response_format 'codex_output_schema'". A blocked capability's optional note is now listed as required and nullable in the Codex output schema, as OpenAI structured output demands, and a null note is dropped before the result is read.
