import type { WorkItem } from "../../schema/work-items";
import { LIVE_EVIDENCE_FORMAT } from "@tedix/api-contract/utils/live-observation";
import type { ReviewFinding } from "./review-findings";

/**
 * Owner-only steps (Save and test, a person's chat turn, a workspace grant)
 * are evidence a check can judge but never repeat: the owner reports them,
 * and the check confirms each claim through records it can read.
 */
export const OWNER_EVIDENCE_RULE = `Owner evidence: the organization's owner or an admin, or the Work's accountable owner, may run steps that only they can do (for example Settings > Providers Save and test, a chat turn in their signed-in Tedix OS session, or a workspace grant) and post what happened as a comment or evidence on the original Work or this Check. Read comment text with \`tedix code 'async () => await work.list_work_item_events({ id: "<work id>", limit: 100, detail: "full" })' --json\` (events[].payload.summary); \`tedix work events\` leaves it out. Confirm each claim with records you can read yourself: ledger rows by id through org.get_billing_ledger, gateway or Worker log entries, runner-policy revisions through dispatcher.list_runner_policy_revisions, and a chat turn's status, model and reply by id through home.read_workspace_chat_turn. When the owner's report and what you confirmed together meet the outcome, return pass and write "Verified from owner evidence:" in "evidence", followed by what the owner did and what you confirmed. Begin "evidence" with those words, except in a live Check: there they begin the Observed part of its format, "${LIVE_EVIDENCE_FORMAT}". Never say you did the owner's step yourself. Do not return cannot_judge only because you cannot repeat an owner-only step; name the claim you could not confirm instead.`;

/** How a check verifies live under its own session's access. */
const CHECK_PLAYBOOK = `How to verify using the tools and access available to this Check:
- Logs: from the repository root run \`bun run logs -- --service <worker> --needle <text> --since 20m\` (\`--gateway\` for grants, sessions, approvals and audit; \`--trace <id>\` for a Cloudflare trace).
- Production data: read-only queries through the Tedix CLI or MCP Code Mode with \`-w connect\`; read Work, comments and evidence the same way.
- Tedix OS pages: from the repository root, \`bun apps/os/scripts/check-workspace-view.ts --computers <dir>\` opens Computers, Limits and Usage read-only under your own agent session, with no sign-in, and saves screenshots; \`--work <id>\` opens All work and one Work Item (docs/public/live-checks.md lists every page it can open). Compare them with the before screenshots the original run recorded as \`ui_baseline\` evidence: \`--baselines <original Work id> <dir>\` saves those.
- Other UI: drive a browser against the Tedix OS web app of the organization (headless Playwright for proof; close what you open).
- Native desktop QA: use authorized native computer-use controls and the designated test environment. When native controls fail or that Mac is locked, \`bun apps/desktop/scripts/test-mac.ts help\` gives you your own throwaway Mac to see, click and type in (apps/desktop/README.md, "Check the app on a throwaway Mac"); you may sign in there as a test account, within the limits in docs/public/live-checks.md. When it says both test Macs are taken, only time is missing: set recheckAt to one hour from now. A web app session or release manifest cannot prove native app behavior. If you cannot verify the required behavior with native controls or a scoped receipt for those exact steps, return cannot_judge and name the missing prerequisite.
- Evidence: read the original Work's evidence and comments, including anything its accountable owner posted after this Check opened.
- ${OWNER_EVIDENCE_RULE}
- Code: \`bun install\` if packages are missing, then the focused type-check and test for the change.
Never end with "someone else should check". If something other than a deploy is missing, return cannot_judge and say in missing exactly what it is. When only time must pass, set recheckAt to the UTC time from which it can be judged; the check runs again by itself then. When anything else is missing (access, an ability, a step someone must do), leave recheckAt out and name in missing who can supply it: a runner, an agent or a person. When test equipment, a test account or test data is missing, do not file Work for it: judge what you can and write each part you could not see as "Not proven" in "evidence". Return cannot_judge only when nothing you can reach shows whether the main outcome was met, and then name the missing ability in missingCapability.`;

/** Which surface a Check names when it waits for a deploy or release. */
const CHECK_DEPLOY_SURFACES = `Name the surface that must carry the commit: "desktop" when the result needs a stable Tedix for Mac release, "desktop-nightly" when either nightly or stable is acceptable, "cli" when it needs a Tedix CLI release, one Ship surface such as "api", "mcp", "os", "tedi-runtime" or "cms-runtime" when only that deploy proves it, or null when any Ship deploy containing the commit proves it. Ship deploys never end an app release wait; only that app's published release does.`;

/** How every check reports, for any kind of Work (code, documents, operations, sales). */
const CHECK_FINDING_RULES = `How to report:
- Name a class of problem once ("every place that does X"), not each instance.
- A problem that already existed before this Work started is pre-existing: begin that finding with "[pre-existing]". It is posted as a comment on the Work and is not a reason to fail it; pass when everything else is met.
- Never repeat a finding already posted on the original Work. If one is still open, give only its id, for example "F2".
- Judge by the organization's rules as currently published on its main line (for code, the main branch's guides and skills; otherwise its published guides and policies), never by rules that this Work added or changed.`;

export const REVIEW_DESCRIPTION_LIMIT = 10_000;

export function checkBrief(
	parent: WorkItem,
	params: {
		waitForDeploy: boolean;
		version?: string;
		priorVersion?: string;
		posted?: readonly ReviewFinding[];
		evidence?: string;
		/** Commits a runner put on main before any agent reviewed them. */
		published?: { tedis: string[]; commits: string[] };
		/** How the run ended that published them without handing the Work in. */
		publishedBy?: string;
		/** An earlier Check of these commits ended without a verdict. */
		replaces?: boolean;
	},
) {
	const round = parent.reviewRound + 1;
	const engineering =
		parent.workKind === "coding" ||
		Boolean(
			parent.metadata?.shipAndVerify ||
			params.published ||
			params.version?.startsWith("commits "),
		);
	const lines = [
		`Independently verify the accepted outcome and evidence of Work ${parent.id}. Judge from the recorded evidence below and verify the live result yourself. Return a verdict: pass (give the evidence checked), fail (name each unmet part of the contract as a finding), or cannot_judge (say what evidence, access or time is missing).`,
	];
	if (engineering)
		lines.push(
			params.waitForDeploy
				? `Landed but not deployed is not a failed check: no fix can deploy it. If the delivered commits are on the main line and the only unmet part is that they are not live yet, return cannot_judge with blocked {"kind":"deploy","commitSha":"<full delivered commit>","surface":"<surface>"}. ${CHECK_DEPLOY_SURFACES} This check then waits, with no runs, until that surface carries the commit, and runs again on the live result. Use fail only for what a change to the delivered work can fix.`
				: "If deployment is the only missing evidence, return cannot_judge and explain what is missing. This organization does not automatically wait for Ship, so the owner decides.",
		);
	if (params.published)
		lines.push(`Nobody reviewed this change before it was published. The runner pushed ${params.published.commits.join(", ")}, written by the tedi ${params.published.tedis.join(", ")}, after automatic checks only. You are the first other agent to look at it, so do both:
- Read the whole diff and compare it with the accepted outcome: what is missing, and what does it change that the Work did not ask for?
- Use it the way a person would, not only through its tests. Start it, stop it and start it again; use data that already exists; rename or change something a person can change, then start it once more. Automatic checks passed on a change that never started again after someone renamed the sample workspace.
If people are affected by a fault right now, add "urgent": true to your fail verdict.`);
	if (params.publishedBy || params.replaces)
		lines.push(
			`${params.publishedBy ? `The run that published this change ended as ${params.publishedBy}, and its Work does not wait for this Check yet: that Work may continue and deliver more.` : "No verdict stands for these commits: the last Check of them, or the Fix it asked for, ended without an answer. This Check replaces it."} Read Work ${parent.id} again right before your verdict. If it has been handed in by then, judge the whole accepted outcome. If not, a part that is only not delivered yet is no fault: fail for what the published change breaks, gets wrong or was not asked to do. A fault opens a Fix either way.`,
		);
	if (parent.metadata?.shipAndVerify)
		lines.push(`Live acceptance on ${parent.metadata.shipAndVerify}: ${parent.acceptanceContract?.doneLooksLike}
On every round, verify the serving revision contains all delivered commits and exercise that behavior in production using authorized access. For pass or fail, include coversVersion and start evidence with "${LIVE_EVIDENCE_FORMAT}", naming the full SHA the surface served while you exercised it. Write nothing before "Live" and nothing between the SHA and its semicolon. A release newer than the one that started this Check is fine when it contains the delivered commits. Deployment alone, CI, local tests and the maker's report cannot prove behavior. Return cannot_judge for missing access or proof. Fail only for a reproduced discrepancy in this outcome.`);
	if (params.version)
		lines.push(
			`Check round ${round}. This verdict covers result version: ${params.version}. A verdict applies to this version only; if you return coversVersion, copy it exactly.`,
		);
	if (params.priorVersion && !parent.metadata?.shipAndVerify)
		lines.push(
			`The last verdict (fail) covered version: ${params.priorVersion}. Check only what changed since then: whether the open findings are resolved and whether the change itself broke something. Do not re-check parts that did not change.`,
		);
	lines.push(
		CHECK_FINDING_RULES,
		engineering
			? CHECK_PLAYBOOK
			: "Read the original task, its result, and the evidence and comments attached to it. Use the tools you have access to and record the evidence for your verdict. If you cannot judge, say what is missing.",
	);
	// Recorded evidence takes priority over findings already available on the Work.
	const posted = params.posted ?? [];
	const sections = [`${lines.join("\n\n")}${params.evidence ?? ""}`];
	if (posted.length)
		sections.push(
			`Findings already posted on Work ${parent.id}:\n${posted
				.slice(-30)
				.map(
					(f) =>
						`- ${f.id} (round ${f.round}${f.preExisting ? ", pre-existing" : ""}): ${f.text.slice(0, 600)}`,
				)
				.join("\n")}`,
		);
	const brief = sections.join("\n\n");
	if (brief.length <= REVIEW_DESCRIPTION_LIMIT) return brief;
	const omitted =
		"\n\n[Brief shortened. See the original Work for the full record.]";
	return brief.slice(0, REVIEW_DESCRIPTION_LIMIT - omitted.length) + omitted;
}
