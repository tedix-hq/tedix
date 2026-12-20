export const captureCheckUsage =
	() => `tedix capture check [days] [--limit <chats>] [--json]

Compare recent local Claude Code, Codex, OpenCode and Devin chats with this
organization's stored session events. This command is read-only: it does not
enable capture, run hooks, retry the outbox or inspect any other provider.`;
