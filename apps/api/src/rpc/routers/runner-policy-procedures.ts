import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { isOwnKeyInstance } from "@tedix/api-contract/utils/runner-providers";
import { listOrgSecrets } from "@tedix/db/queries/organization-secrets";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { canStartChatsOnOwnModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
	readCurrentRunnerPolicy,
} from "@tedix/db/queries/runner-policy";
import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import { getRequestOrganizationMembership } from "../org-membership";
import type { BaseContext } from "../context";
import { requireOrgId } from "../org-scope";
import {
	withAuthorization,
	callerReceivesBillingFigures,
	isPersonWithCurrentRole,
	withholdsRoutingFigures,
} from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { runnerModelUpgrades } from "./runner-model-upgrades";

const MAX_CACHED_RUNNER_POLICIES = 64;
const runnerPolicies = new Map<
	string,
	NonNullable<Awaited<ReturnType<typeof readCurrentRunnerPolicy>>>
>();

/**
 * A provider's prepaid balance is a billing figure. The API weighs it when it
 * scores routes, so only a person with billing access gets it here. A runner
 * paces its own routes by `startupCredits`, so the current policy keeps those
 * for it (`forRunner`).
 */
function readablePolicy(
	context: BaseContext,
	policy: OrganizationRunnerPolicy,
	forRunner = false,
): OrganizationRunnerPolicy {
	if (callerReceivesBillingFigures(context)) return policy;
	const { startupCredits, ...routing } = policy.routing ?? {};
	return {
		...policy,
		...(policy.routing && {
			routing: {
				...routing,
				...(startupCredits &&
					forRunner &&
					!withholdsRoutingFigures(context) && { startupCredits }),
			},
		}),
		...(policy.providers && {
			providers: Object.fromEntries(
				Object.entries(policy.providers).map(
					([id, { creditPool: _creditPool, ...provider }]) => [id, provider],
				),
			),
		}),
	};
}

/** A saved revision; a balance refresh names the new balance in its reason. */
function readableRevision<
	T extends { policy: OrganizationRunnerPolicy; reason?: string | null },
>(context: BaseContext, revision: T, forRunner = false): T {
	return {
		...revision,
		policy: readablePolicy(context, revision.policy, forRunner),
		...(revision.reason &&
			!callerReceivesBillingFigures(context) && {
				reason: publicWorkText(revision.reason),
			}),
	};
}

/**
 * A caller that could not read the credits cannot mean to remove them, so
 * saving the policy it read keeps the stored ones.
 */
function withStoredCredits(
	policy: OrganizationRunnerPolicy,
	stored: OrganizationRunnerPolicy | undefined,
): OrganizationRunnerPolicy {
	const startupCredits = stored?.routing?.startupCredits;
	return {
		...policy,
		...(policy.routing &&
			startupCredits &&
			!policy.routing.startupCredits && {
				routing: { ...policy.routing, startupCredits },
			}),
		...(policy.providers && {
			providers: Object.fromEntries(
				Object.entries(policy.providers).map(([id, provider]) => {
					const creditPool = stored?.providers?.[id]?.creditPool;
					return [
						id,
						creditPool && !provider.creditPool
							? { ...provider, creditPool }
							: provider,
					];
				}),
			),
		}),
	};
}

export const getRunnerPolicy = os.getRunnerPolicy
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const current = await readCurrentRunnerPolicy(
			context.db,
			organizationId,
			runnerPolicies.get(organizationId),
		);
		runnerPolicies.delete(organizationId);
		const modelUpgrades = input?.availableModels?.length
			? await runnerModelUpgrades(
					context,
					organizationId,
					current?.policy ?? platformRunnerPolicy,
					!current,
					input.availableModels,
				).catch(() => [])
			: undefined;
		if (!current)
			return {
				current: null,
				inherited: readablePolicy(context, platformRunnerPolicy, true),
				modelUpgrades,
			};
		if (runnerPolicies.size >= MAX_CACHED_RUNNER_POLICIES) {
			runnerPolicies.delete(runnerPolicies.keys().next().value!);
		}
		runnerPolicies.set(organizationId, current);
		return {
			current: readableRevision(context, current, true),
			modelUpgrades,
		};
	});

export const policyHistory = os.listRunnerPolicyRevisions
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const revisions = await listRunnerPolicyRevisions(
			context.db,
			organizationId,
			input.limit,
			input.beforeRevision,
		);
		return {
			revisions: revisions.map((revision) =>
				readableRevision(context, revision),
			),
		};
	});

export async function requireOwner(
	context: Parameters<typeof requireOrgId>[0],
	allowMachineWritesAdmin = false,
	approvedChatDefault = false,
) {
	const organizationId = requireOrgId(context);
	const subject = context.user?.sub;
	const member =
		context.authType === "user" && subject
			? await getRequestOrganizationMembership(
					context,
					organizationId,
					subject,
					{
						canonicalUserId: context.userId ?? undefined,
					},
				)
			: null;
	const admin =
		allowMachineWritesAdmin &&
		member?.status === "active" &&
		member.role === "admin";
	if (admin && !approvedChatDefault && !isPersonWithCurrentRole(context))
		throw baseErrorConstructors.FORBIDDEN({
			message: "Administrators make this change themselves in Tedix OS",
		});
	if (
		!subject ||
		member?.status !== "active" ||
		(member.role !== "owner" && !admin)
	)
		throw baseErrorConstructors.FORBIDDEN({
			message: "Only an organization owner can change runner policy",
		});
	return {
		organizationId,
		updatedBy: member.userId ?? subject,
		role: member.role,
	};
}

/** Administrator edits leave the rest of the organization's routing policy intact. */
function administratorMayApply(
	currentPolicy: OrganizationRunnerPolicy | undefined,
	policy: OrganizationRunnerPolicy,
) {
	const {
		machineWriteMode: previousMode,
		providers: previousProviders,
		newChatModelRef: previousChatModelRef,
		newChatModelOfferDismissed: previousChatOffer,
		...previous
	} = currentPolicy ?? platformRunnerPolicy;
	const {
		machineWriteMode,
		providers,
		newChatModelRef,
		newChatModelOfferDismissed,
		...next
	} = policy;
	const settingChanged =
		(machineWriteMode ?? "allow") !== (previousMode ?? "allow");
	const before = effectiveProviders({ providers: previousProviders });
	const after = effectiveProviders({ providers });
	const added = Object.entries(after).filter(
		([id]) => !Object.hasOwn(before, id),
	);
	const addsOwnKeys =
		!settingChanged &&
		added.length > 0 &&
		Object.entries(before).every(
			([id, provider]) =>
				stableStringify(provider) === stableStringify(after[id]),
		) &&
		added.every(([id, provider]) => isOwnKeyInstance(id, provider));
	const changesMachineWrites =
		settingChanged &&
		stableStringify(previousProviders) === stableStringify(providers);
	const changesChatDefault =
		!settingChanged &&
		(newChatModelRef !== previousChatModelRef ||
			newChatModelOfferDismissed !== previousChatOffer) &&
		stableStringify(previousProviders) === stableStringify(providers);
	return (
		stableStringify(previous) === stableStringify(next) &&
		(changesMachineWrites || addsOwnKeys || changesChatDefault)
	);
}

/** After a save, check the providers whose key or address changed. */
export function checkProvidersAfterSave(
	context: BaseContext,
	organizationId: string,
) {
	context.waitUntil?.(
		import("../../jobs/provider-connection-checks").then(
			({ checkChangedProviders }) =>
				checkChangedProviders(context.env, organizationId),
		),
	);
}

export const refreshAzureCredits = os.refreshAzureCredits
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId, updatedBy } = await requireOwner(context);
		const { refreshAzurePool } =
			await import("../../jobs/provider-credit-refresh");
		return refreshAzurePool(
			context.db,
			context.env,
			organizationId,
			input.providerId,
			updatedBy,
			new Date(),
		);
	});

export const setRunnerPolicy = os.setRunnerPolicy
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const approvedChatDefault = Boolean(
			context.workspaceAgentTurnId && context.workspaceNewChatModelApprovalId,
		);
		const { organizationId, updatedBy, role } = await requireOwner(
			context,
			true,
			approvedChatDefault,
		);
		const creditsHidden = !callerReceivesBillingFigures(context);
		let policy = input.policy;
		const conflict = () =>
			baseErrorConstructors.CONFLICT({
				message:
					"Runner policy changed. Read its current revision before saving again.",
			});
		const [current] = await listRunnerPolicyRevisions(
			context.db,
			organizationId,
			1,
		);
		if ((current?.revision ?? 0) !== input.expectedRevision) throw conflict();
		if (approvedChatDefault) {
			// A chat card approves only the model choice, even for an owner.
			policy = {
				...(current?.policy ?? platformRunnerPolicy),
				newChatModelRef: policy.newChatModelRef,
			};
			if (current && policy.newChatModelRef === current.policy.newChatModelRef)
				return readableRevision(context, current);
		}
		if (creditsHidden) policy = withStoredCredits(policy, current?.policy);
		// A client unaware of the setting cannot clear a saved choice or offer.
		if (
			policy.newChatModelRef === undefined &&
			current?.policy.newChatModelRef !== undefined
		)
			policy = { ...policy, newChatModelRef: current.policy.newChatModelRef };
		if (current?.policy.newChatModelOfferDismissed)
			policy = { ...policy, newChatModelOfferDismissed: true };
		if (role === "admin" && !administratorMayApply(current?.policy, policy))
			throw baseErrorConstructors.FORBIDDEN({
				message:
					"Administrators can add key providers, choose the new chat model, and control file changes and commands.",
			});
		if (
			policy.newChatModelRef &&
			policy.newChatModelRef !== current?.policy.newChatModelRef
		) {
			const { buildModelCatalogProjection } =
				await import("../../services/model-catalog-projection");
			const { models } = await buildModelCatalogProjection({
				db: context.db,
				env: context.env,
				organizationId,
				tedi: null,
				includeDenied: false,
				runnerPolicy: policy,
			});
			if (
				!models.some(
					(model) =>
						model.ref === policy.newChatModelRef &&
						canStartChatsOnOwnModel(model),
				)
			)
				throw baseErrorConstructors.BAD_REQUEST({
					message: "Choose an available model on your organization's own AI.",
				});
		}
		const revision = await appendRunnerPolicyRevision(context.db, {
			organizationId,
			...input,
			policy,
			updatedAt: new Date().toISOString(),
			updatedBy,
		});
		if (!revision) throw conflict();
		checkProvidersAfterSave(context, organizationId);
		return readableRevision(context, revision);
	});

export const restoreRunnerProviders = os.restoreRunnerProviders
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		if (!isPersonWithCurrentRole(context))
			throw baseErrorConstructors.FORBIDDEN({
				message: "An owner or admin restores providers in Tedix OS",
			});
		const { organizationId, updatedBy, role } = await requireOwner(
			context,
			true,
		);
		const conflict = () =>
			baseErrorConstructors.CONFLICT({
				message:
					"Providers changed. Review the current revision before restoring.",
			});
		const [current] = await listRunnerPolicyRevisions(
			context.db,
			organizationId,
			1,
		);
		if (!current || current.revision !== input.expectedRevision)
			throw conflict();
		const [target] =
			input.revision === 0
				? []
				: await listRunnerPolicyRevisions(
						context.db,
						organizationId,
						1,
						input.revision + 1,
					);
		if (
			input.revision >= current.revision ||
			(input.revision !== 0 && target?.revision !== input.revision)
		)
			throw baseErrorConstructors.NOT_FOUND({
				message: "Choose an earlier provider revision.",
			});

		const previousPolicy = target?.policy ?? platformRunnerPolicy;
		const providers = { ...effectiveProviders(previousPolicy) };
		const active = effectiveProviders(current.policy);
		const names = new Set(
			(await listOrgSecrets(context.db, organizationId)).map(
				({ name }) => name,
			),
		);
		for (const [id, provider] of Object.entries(providers)) {
			const gateway = provider.gateway && gatewayEndpoint(provider.gateway);
			const refs = gateway
				? [gateway.secretRef, ...Object.values(gateway.headerSecretRefs)]
				: provider.apiKey
					? [provider.apiKey.secretRef]
					: [];
			if (refs.length === 0) continue;
			// A stored key may have changed since this snapshot. Do not send it to a
			// historical endpoint or re-enable a provider whose key was removed.
			if (
				refs.some((ref) => !names.has(ref)) ||
				stableStringify(provider.gateway ?? provider.apiKey) !==
					stableStringify(active[id]?.gateway ?? active[id]?.apiKey)
			)
				providers[id] = { ...provider, enabled: false };
		}
		const restored = {
			...current.policy,
			providers,
			sourceOrder: previousPolicy.sourceOrder,
		};
		if (role === "admin" && !administratorMayApply(current.policy, restored))
			throw baseErrorConstructors.FORBIDDEN({
				message:
					"Only an owner can restore a revision that changes more than added key providers.",
			});
		const saved = await appendRunnerPolicyRevision(context.db, {
			organizationId,
			expectedRevision: input.expectedRevision,
			updatedBy,
			updatedAt: new Date().toISOString(),
			reason:
				input.revision === 0
					? "Restored default providers"
					: `Restored providers from revision #${input.revision}`,
			policy: restored,
		});
		if (!saved) throw conflict();
		checkProvidersAfterSave(context, organizationId);
		return readableRevision(context, saved);
	});
