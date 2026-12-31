export const sessionRunUsage = `Run one session or import a saved transcript.
tedix session run --executor codex|claude-code|cursor|antigravity|opencode|devin|t3|tedi|skill --brief <file> --project <id>
  [--model <id>] [--reasoning <effort>] [--permission <json>] [--rate-scope <scope>] [--work-item <id>]
  [--transcript <file>] [--telemetry <file>] [-- <command> [args...]]
tedix session import --executor codex|claude-code|antigravity --transcript <file> --project <id> [--apply]
The T3 executor uses --model <provider-instance/model> and optional --model-options <json>. Omit the command after --.
Devin needs no command after --; its runner supplies prompt-file, resume and permission arguments.

Registers observations using the owner's selected organization. A report grants no
Work execution authority: the child still obtains its own Attempt with session start.
Omit the command for built-in Codex and Claude Code sessions.
Claude JSON output selects its native transcript. Configured executors receive a loopback OTLP HTTP/JSON
endpoint in OTEL_EXPORTER_OTLP_ENDPOINT or write the common telemetry JSON to TEDIX_LANE_TELEMETRY_PATH.
Missing facts remain unknown. Import previews by default. Retry a saved observation with
tedix session report --input-file <receipt> [--session-transcript <file>]`;

/** The command line was refused before any model ran, so no route is at fault. */
export class SessionCommandLineError extends Error {}
