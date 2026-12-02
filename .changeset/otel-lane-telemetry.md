---
"@tedix/cli": patch
---

Add a loopback OpenTelemetry OTLP HTTP/JSON collector (`gen_ai.*`, Claude Code, and Codex conventions) for configured lane executors, support `tedix lane import --executor antigravity`, and include Antigravity `cache_read_tokens` in total `usage.input` with per-step `usageSamples`.
