import type { LearnDeps } from "./learn-options";

export const learnUsage = `Teach Tedix from your past local agent sessions

  tedix learn import-memory --directory <path> [--date YYYY-MM-DD] [--type feedback|project] [--repository <origin>] [--manifest <file>] [--apply]

Previews eligible feedback and project notes. Reference and stale notes are skipped.
--apply uploads bounded candidates with file evidence; project notes await review.

  tedix learn onboard [--dry-run [--with-model]] [--since <YYYY-MM-DD>] [--no-model] [--wait]

Runs import-sessions, profile, analyze-sessions and context below, in that
order: what a new member runs once. It works in the background and returns at once
(--wait stays in the foreground); its proposals arrive in your Tedix inbox.
Run it again to resume a run that stopped. Nothing reaches the shared board
until you accept a proposal, in Tedix (Work > Needs you), in chat or with
tedix learn review.

--dry-run quickly previews session counts per host and organization, preference
note counts and topic candidates from titles locally, without a model or board
matching. Nothing is saved or sent. --dry-run --with-model runs the full model
preview in the foreground and takes a few minutes.

  tedix learn profile [--dry-run] [--no-upload] [--since <YYYY-MM-DD>] [--space <workspace-id>] [--json]

Reads every local transcript in full (sub-agents and supervisor runs too) and
writes "What Tedix knows about you" to your own Tedix space: your active
projects linked to the board, open loops, workflows Tedix could take over,
the people you work with, how you work, and three things it can do now, which
also arrive as inbox proposals. Your local claude (haiku, else codex)
summarises each session, then each workstream, then you; summaries are cached
so a re-run reads only new sessions. Only the document and the proposals are
uploaded. --dry-run counts without a model; --no-upload keeps the document in
a local preview.

  tedix learn import-sessions [--dry-run] [--since <YYYY-MM-DD>] [--limit <n>] [--no-mine] [--json]

Reads your Claude Code transcripts (~/.claude/projects) and Codex sessions
(~/.codex/sessions, ~/.codex/archived_sessions) on this machine and sends only
decision pairs: the redacted tail of the agent's last message before each of
your replies, and your redacted reply. Tool output, injected context, pasted
logs, slash commands and sub-agent threads stay local; no transcript is uploaded.

A session in a repository goes to the organization that repository is bound
to (tedix setup agents context bind); a session outside any repository goes to
your default organization. Anything else is skipped and counted.
Preference notes your agents keep (Claude Code user and feedback memories,
the preference section of Codex's memory summary) are sent the same way.
Re-running is safe: imported turns are recognized and not recorded twice.
After the upload your decisions are mined into personal lessons (--no-mine
skips that; the nightly reflection also mines them).

--dry-run prints counts and five samples and sends nothing.

  tedix learn analyze-sessions [--dry-run] [--since <YYYY-MM-DD>]
      [--project [<workspace>/<organization>=]<project-id>] [--no-model] [--json]

Reads the same sessions whole and keeps, per organization, one Work Item for
each of: repeated requests (skill or command candidates), friction hotspots
(repeated tool errors, retry loops, denials, stalls) and a decision log. Only
counts and short redacted paraphrases are sent; a re-run updates the same three
items. Decisions are extracted by your local claude CLI (--no-model skips them).
--project files new items under that project; existing items are found and
updated in place. Each person's run replaces only their own section.

  tedix learn context [--dry-run] [--since <YYYY-MM-DD>] [--no-model] [--json]
  tedix learn review [--accept <numbers|all>] [--reject <numbers|all>] [--json]

context finds the tasks, goals and projects your sessions show (session titles,
Codex goals, your first requests; grouped by your local claude CLI unless
--no-model) and matches each against the organization's projects and Work,
read-only. Work already on the board is reported, never filed again; a task
that fits a project becomes a proposal in your Tedix inbox, and a body of work
no project or epic fits becomes one epic proposal with its tasks. review asks
about each open proposal; accepting creates the Work, declining is remembered.
Proposal numbers run across all organizations shown by review.
Re-running either command asks and creates nothing twice.`;

export async function runLearnCommand(
	argv: string[],
	deps: LearnDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const [action, ...args] = argv;
	if (!action || action === "--help" || action === "-h" || action === "help") {
		write(learnUsage);
		return 0;
	}
	if (action === "import-memory") {
		const { runMemoryImport } = await import("./learn-memory");
		return runMemoryImport(args, deps);
	}
	if (action === "analyze-sessions") {
		const { runAnalyzeSessions } = await import("./learn-analyze");
		return runAnalyzeSessions(args, deps);
	}
	if (action === "profile") {
		const { runProfile } = await import("./learn-profile");
		return runProfile(args, deps);
	}
	if (action === "context" || action === "review" || action === "onboard") {
		if (action === "context")
			return (await import("./learn-context")).runContext(args, deps);
		if (action === "review")
			return (await import("./learn-review")).runReview(args, deps);
		return (await import("./learn-onboard")).runOnboard(args, deps);
	}
	if (action !== "import-sessions") {
		write(learnUsage);
		return 2;
	}
	const { runImportSessions } = await import("./learn-import");
	return runImportSessions(args, deps);
}
