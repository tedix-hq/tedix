# @tedix/voice

Worker-side voice for the kernel (`apps/api`) and the Agent runtime
(`apps/tedi-runtime`).

| Entry point                    | Source                   | Owns                                                                                                    |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------- |
| `@tedix/voice/billing`         | `src/billing.ts`         | Providers admission seam: each attempt runs on an admitted route, then settles by seconds or characters |
| `@tedix/voice/provider-models` | `src/provider-models.ts` | Default Workers AI and Azure voice model names                                                          |
| `@tedix/voice/runtime`         | `src/runtime.ts`         | Live-call helpers: the instrumented, self-healing transcriber, WebSocket wire guard, transcript filters |
| `@tedix/voice/stt`             | `src/stt.ts`             | Voice-note and turn-attachment speech-to-text on the organization's key or Tedix's Azure and Workers AI |
| `@tedix/voice/tts`             | `src/tts.ts`             | Spoken replies on the organization's key or Tedix's Azure and Workers AI Aura                           |

`bun run test:run` runs every `src/*.test.ts` as a plain Bun script.
