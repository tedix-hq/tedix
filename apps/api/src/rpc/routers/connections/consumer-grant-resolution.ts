import {
	CONNECTION_ACCESS_LIST_NAMES,
	type ConnectionAccessList,
	type ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import { getConnectionConsumerGrants } from "@tedix/db/queries/organizations/provider-settings";
import {
	getPersonalConnectionConsumerGrants,
	readPersonalConnectionConsumerPolicy,
} from "@tedix/db/queries/personal-connection-grants";
import {
	createConnectionAccessRequest,
	getConnectionAccessOwner,
} from "@tedix/db/queries/connection-access/requests";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createReasonedError,
} from "../../orpc";

export const CONNECTION_CONSUMER_NOT_GRANTED =
	"connection_consumer_not_granted";

/** The tedi and exact skill revision a signed-in owner is reviewing a tool for. */
export type ConsentReviewConsumer = {
	tediId: string;
	skill: { id: string; revision: number };
};

type Consumer = {
	tediId?: string | null;
	skill?: { id: string; revision: number | null };
};

function allows(
	policy: ConnectionConsumerGrants | null,
	{ tediId, skill }: Consumer,
) {
	return (
		!policy ||
		policy.mode === "all" ||
		Boolean(tediId && policy.tediIds.includes(tediId)) ||
		policy.skills.some(
			(item) => item.id === skill?.id && item.revision === skill.revision,
		)
	);
}

/**
 * The owner's lists that would still refuse this tedi and skill revision after
 * the owner's own consent. The same lists stop the run itself.
 */
export async function personalListsRefusing(
	context: BaseContext,
	input: {
		organizationId: string;
		providerId: string;
		connectionInstanceId: string;
		personalUserId: string;
	},
	consumer: Consumer,
): Promise<ConnectionAccessList[]> {
	const ownerUserId = await getConnectionAccessOwner(context.db, input);
	if (!ownerUserId) return [];
	const read = (instanceId?: string) =>
		readPersonalConnectionConsumerPolicy(
			context.db,
			ownerUserId,
			input.organizationId,
			input.providerId,
			instanceId,
		);
	const [app, account] = await Promise.all([
		read(),
		read(input.connectionInstanceId),
	]);
	return [
		...(allows(app, consumer) ? [] : ["app" as const]),
		...(allows(account, consumer) ? [] : ["account" as const]),
	];
}

export async function enforceConnectionConsumerGrants(
	context: BaseContext,
	input: {
		organizationId: string;
		providerId: string;
		connectionInstanceId?: string;
		personalUserId?: string;
		/**
		 * Check an organization connection's limits for this consumer instead of
		 * the caller. Set only by a consent review that returns no credential.
		 */
		consentReview?: ConsentReviewConsumer;
	},
	ownerConsent?: "verified-owner-consent",
) {
	// The owner's direct use (including through their own verified owner-host
	// plugin session) does not make an agent a permitted consumer.
	if (
		input.personalUserId &&
		!context.tediId &&
		!context.externalAgentPrincipalId &&
		((context.authType === "user" &&
			(context.descopeUserId ?? context.user?.sub) === input.personalUserId) ||
			(context.authType === "service-binding" &&
				context.serviceBindingPrincipal === "mcp-edge" &&
				context.headers.get("X-Tedix-Caller-Type") ===
					"mcp-edge-personal-owner" &&
				context.gatewayEndUserId === input.personalUserId))
	)
		return;
	const ownerUserId = input.personalUserId
		? await getConnectionAccessOwner(context.db, input)
		: undefined;
	if (input.personalUserId && !ownerUserId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			input.connectionInstanceId
				? "This personal account belongs to another person, or its owner is no longer an active member of this organization"
				: "Personal connection owner is not active in this organization",
		);
	// An independently verified owner consent is itself an explicit grant.
	// A stored provider or account restriction still limits that consent.
	const readPersonalPolicy = ownerConsent
		? readPersonalConnectionConsumerPolicy
		: getPersonalConnectionConsumerGrants;
	const readPolicy = (instanceId?: string) =>
		ownerUserId
			? readPersonalPolicy(
					context.db,
					ownerUserId,
					input.organizationId,
					input.providerId,
					instanceId,
				)
			: getConnectionConsumerGrants(
					context.db,
					input.organizationId,
					input.providerId,
					instanceId,
				);
	const policies = [await readPolicy()];
	if (input.connectionInstanceId)
		policies.push(await readPolicy(input.connectionInstanceId));
	if (policies.every((policy) => !policy || policy.mode === "all")) return;
	const reviewed = input.personalUserId ? undefined : input.consentReview;
	if (reviewed) {
		if (policies.every((policy) => allows(policy, reviewed))) return;
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			CONNECTION_CONSUMER_NOT_GRANTED,
			"This connection is limited to chosen tedis and skill revisions, and neither this tedi nor this skill revision is on the list. Add one in Admin > Connections, then try again.",
		);
	}
	// The MCP edge strips public skill headers; only its trusted binding carries run provenance.
	const runId =
		context.authType === "service-binding" &&
		context.tediId &&
		context.headers.get("X-Tedix-Skill-Run-Id");
	const run = runId
		? await getSkillRun(
				context.db,
				runId,
				input.organizationId,
				context.env.ENVIRONMENT,
			)
		: undefined;
	const verifiedRun =
		run?.tediId === context.tediId &&
		(run?.status === "running" || run?.status === "queued")
			? run
			: undefined;
	const consumer: Consumer = {
		tediId: context.tediId,
		...(verifiedRun
			? {
					skill: {
						id: verifiedRun.skillId,
						revision: verifiedRun.skillRevision,
					},
				}
			: {}),
	};
	const refusing = policies.flatMap((policy, index) =>
		allows(policy, consumer)
			? []
			: [CONNECTION_ACCESS_LIST_NAMES[index === 0 ? "app" : "account"]],
	);
	if (refusing.length === 0) return;
	let requested = false;
	if (context.tediId) {
		try {
			const owner =
				ownerUserId ?? (await getConnectionAccessOwner(context.db, input));
			if (owner)
				requested = Boolean(
					await createConnectionAccessRequest(
						context.db,
						{
							organizationId: input.organizationId,
							providerId: input.providerId,
							connectionInstanceId: input.connectionInstanceId,
							scope: input.personalUserId ? "user" : "tenant",
							ownerUserId: owner,
							tediId: context.tediId,
							...(verifiedRun?.skillRevision
								? {
										skill: {
											id: verifiedRun.skillId,
											revision: verifiedRun.skillRevision,
										},
									}
								: {}),
						},
						verifiedRun?.workItemId,
					),
				);
		} catch (error) {
			console.error("[Connections] Could not record access request", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	throw createReasonedError(
		ErrorCodes.FORBIDDEN,
		CONNECTION_CONSUMER_NOT_GRANTED,
		`Not granted for this connection. Refused by ${refusing.map((name) => `"${name}"`).join(" and ")} under "Who can use this account". ${
			requested
				? "An access request is in the connection owner's inbox."
				: "Ask the connection owner to allow this tedi or skill."
		}`,
	);
}
