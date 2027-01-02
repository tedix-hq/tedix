import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { scheduledSkillSignInAuthor } from "@tedix/db/queries/skill-schedules/browser-sign-in";
import { workItemAllowsCreatorSignIn } from "@tedix/db/queries/work-items/specification-access";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import type { ActiveTurnBinding } from "./runtime-state";
import type { ChatTurnParams } from "./chat-turn-input";

/** Store the revocation beside the immutable dispatch, without changing its input. */
export function revokeAutomationSignInForSteering(
	storage: DurableObjectStorage,
	runId: string,
	sessionKey: string,
): void {
	const key = `runtime-admission-workflow:${runId}`;
	const dispatch = storage.kv.get<{
		params: ChatTurnParams;
		automationSignInRevoked?: boolean;
	}>(key);
	if (
		!dispatch ||
		dispatch.params.sessionKey !== sessionKey ||
		dispatch.automationSignInRevoked
	)
		return;
	const { params } = dispatch;
	if (params.scheduledSkillSignIn || (params.workItemId && params.actingUserId))
		storage.kv.put(key, { ...dispatch, automationSignInRevoked: true });
}

export function automationSignInRevoked(
	storage: DurableObjectStorage,
	runId: string,
): boolean {
	return (
		storage.kv.get<{ automationSignInRevoked?: boolean }>(
			`runtime-admission-workflow:${runId}`,
		)?.automationSignInRevoked === true
	);
}

export async function automationBrowserSignIn(
	env: Cloudflare.Env,
	identity: { orgId: string; tediId: string },
	input: McpFacetTurnInput,
): Promise<ActiveTurnBinding["automationSignIn"]> {
	if (
		input.trust === "untrusted" ||
		input.callerTrust === "foreign" ||
		input.noFunds ||
		input.executionRestriction ||
		input.trustedInstructionOrigin === "computer_execution" ||
		!identity.orgId ||
		!identity.tediId
	)
		return undefined;
	const { scheduledSkillSignIn, workItemId, homeRunId, actingUserId } = input;
	if (scheduledSkillSignIn && !workItemId && !homeRunId) {
		const environment =
			env.ENVIRONMENT === "production" || env.ENVIRONMENT === "staging"
				? env.ENVIRONMENT
				: "development";
		const readAuthor = () =>
			scheduledSkillSignInAuthor(coreQueryDb(env), {
				...identity,
				...scheduledSkillSignIn,
				environment,
			});
		const author = await readAuthor();
		if (!author?.userId) return undefined;
		return {
			userId: author.userId,
			workflowRunId: scheduledSkillSignIn.runId,
			scheduledInstructions: skillInstructionBody(author.skillDoc),
			recheck: async () => (await readAuthor())?.userId === author.userId,
		};
	}
	if (
		!scheduledSkillSignIn &&
		workItemId &&
		homeRunId &&
		actingUserId &&
		input.callerTrust === "member"
	) {
		const recheck = () =>
			workItemAllowsCreatorSignIn(coreQueryDb(env), {
				...identity,
				workItemId,
				subject: actingUserId,
			});
		if (await recheck()) return { userId: actingUserId, recheck };
	}
	return undefined;
}
