import type { DispatcherLog } from "./lane-dispatch-log";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import { UUID_RE } from "./work-identity";
import { recordDispatcherRules } from "./dispatcher-health";
import { requestedRun } from "./lane-dispatch-calls";

interface RulesAsset {
	id: string;
	slug?: string | null;
	revision: number;
	content: string;
	lifecycleState: string;
}

/** What one run is briefed with, and which published texts it came from. */
interface RunRules {
	content: string;
	label: string;
	runnerRulesVersion: number;
	rulesId?: string;
	rulesRevision?: number;
}

/** How often a runner with no Work to start re-reads its rules. */
const RULES_CHECK_INTERVAL_MS = 86_400_000;
/** How often the same rules problem is written to the supervisor log. */
const RULES_WARNING_REPEAT_MS = 600_000;

export class DispatcherRules {
	private passRules?: Promise<RunRules>;
	constructor(
		private readonly directory: string,
		private readonly skillName: () => string | undefined,
		private readonly call: DispatcherCall,
		private readonly log: DispatcherLog["log"],
	) {}
	beginPass() {
		this.passRules = undefined;
	}
	/**
	 * The rules for a run, read at most once per pass: every preparation of a
	 * pass shares one read.
	 */
	forRun(): Promise<RunRules> {
		// A requested start skips the call queue, so it must not wait on a queued read.
		if (requestedRun.getStore()?.direct) return this.readRules();
		if (!this.passRules) {
			const read = this.readRules();
			read.catch(() => {
				if (this.passRules === read) this.passRules = undefined;
			});
			this.passRules = read;
		}
		return this.passRules;
	}
	private rulesCheckedAt = 0;
	private rulesWarnedAt = 0;
	private rulesWarning?: string;
	private cachedRulesSkill?: { name: string; entry: RulesAsset };
	/**
	 * In the first pass and then once a day, an idle runner still says which
	 * rules skill it depends on and whether its rules can be read. Runs inside
	 * the pass, after its guards, so it never reads during a dark wake or a
	 * gateway cooldown.
	 */
	async declare(): Promise<void> {
		if (Date.now() - this.rulesCheckedAt < RULES_CHECK_INTERVAL_MS) return;
		try {
			await this.readRules();
		} catch {
			// Said in the log by the read. Look again soon, so the warning clears
			// once the rules are back without waiting for Work to arrive.
			this.rulesCheckedAt =
				Date.now() - RULES_CHECK_INTERVAL_MS + RULES_WARNING_REPEAT_MS;
		}
	}
	/** Says a rules problem in the supervisor log, and again when it changes or lasts. */
	private warnRules(problem: string) {
		const now = Date.now();
		if (
			problem === this.rulesWarning &&
			now - this.rulesWarnedAt < RULES_WARNING_REPEAT_MS
		)
			return;
		this.rulesWarning = problem;
		this.rulesWarnedAt = now;
		this.log("rules-problem", undefined, problem);
	}
	/**
	 * The rules a run is briefed with: the runner rules every organization
	 * inherits, then this organization's own rules skill when one is configured
	 * and active. Without the inherited rules nothing is admitted. A configured
	 * skill that is missing or not active is reported in the supervisor log and
	 * the health report, and runs go on with the inherited rules alone.
	 */
	private async readRules(): Promise<RunRules> {
		this.rulesCheckedAt = Date.now();
		let inherited: { content?: unknown; version?: unknown } | null | undefined;
		let unread: string | undefined;
		try {
			inherited = (
				await this.call<{ rules?: typeof inherited }>([
					"work",
					"runner-rules",
					"--input",
					"{}",
				])
			).rules;
		} catch (error) {
			unread = String((error as Error).message ?? error).slice(0, 200);
		}
		if (
			typeof inherited?.content !== "string" ||
			!Number.isInteger(inherited.version)
		) {
			const problem = `runner rules ${unread ? `could not be read (${unread})` : "are not published for this installation"}: no work will be admitted until they can be read`;
			recordDispatcherRules(this.directory, { problem });
			this.warnRules(problem);
			throw new Error(problem);
		}
		const rules: RunRules = {
			content: inherited.content,
			label: `runner rules version ${inherited.version}`,
			runnerRulesVersion: inherited.version as number,
		};
		const name = this.skillName();
		if (!name) {
			this.cachedRulesSkill = undefined;
			recordDispatcherRules(this.directory, {});
			return rules;
		}
		const cached =
			this.cachedRulesSkill?.name === name
				? this.cachedRulesSkill.entry
				: undefined;
		const { entry, unchanged } = await this.call<{
			entry: RulesAsset | null;
			unchanged?: true;
		}>([
			"work",
			"runner-rules-skill",
			"--input",
			JSON.stringify({
				...(UUID_RE.test(name) ? { id: name } : { slug: name }),
				...(cached
					? { ifActiveRevision: { id: cached.id, revision: cached.revision } }
					: {}),
			}),
		]);
		const skill = unchanged ? cached : entry;
		if (skill === undefined)
			throw new Error("The gateway returned no revisioned rules skill");
		if (skill === null) {
			this.cachedRulesSkill = undefined;
			const problem = `rules skill ${name} was not found: runs start with the shared runner rules only, without this organization's own rules`;
			recordDispatcherRules(this.directory, { problem });
			this.warnRules(problem);
			return rules;
		}
		if (skill.lifecycleState !== "active") {
			this.cachedRulesSkill = undefined;
			const problem = `rules skill ${skill.slug ?? name} is ${skill.lifecycleState}: runs start with the shared runner rules only, without this organization's own rules, until it is restored`;
			recordDispatcherRules(this.directory, { skillId: skill.id, problem });
			this.warnRules(problem);
			return rules;
		}
		if (
			typeof skill.content !== "string" ||
			typeof skill.id !== "string" ||
			!Number.isInteger(skill.revision)
		)
			throw new Error("The organization's rules skill has no revisioned text");
		this.cachedRulesSkill = { name, entry: skill };
		recordDispatcherRules(this.directory, { skillId: skill.id });
		this.rulesWarning = undefined;
		return {
			content: `${rules.content}\n\n${skill.content}`,
			label: `${rules.label}, and skill ${skill.id}, revision ${skill.revision}`,
			runnerRulesVersion: rules.runnerRulesVersion,
			rulesId: skill.id,
			rulesRevision: skill.revision,
		};
	}
}
