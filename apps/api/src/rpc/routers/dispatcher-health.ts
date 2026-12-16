import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	effectiveProviders,
	gatewayForModelRef,
	gatewayProviderId,
	isOwnKeyInstance,
} from "@tedix/api-contract/utils/runner-providers";
import { listOrgSecrets } from "@tedix/db/queries/organization-secrets";
import { listProviderConnectionChecks } from "@tedix/db/queries/provider-connection-checks";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import {
	encryptSecret,
	generateSecretHint,
} from "@tedix/db/utils/secrets-encryption";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	readKeySecret,
	resolveGatewayHeaders,
} from "../../services/provider-key-admission";
import { probeGateway } from "../../services/gateway-probe";
import {
	bedrockKeyTestModel,
	testProviderKey as runProviderKeyTest,
} from "../../services/provider-key-test";
import { providerTestGuard } from "../../services/provider-test-guard";
import { listProviderKeyModels as listVendorModels } from "../../services/provider-key-models";
import {
	lastProviderKeyCalls,
	listProviderKeyUsage,
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { readRunnerUsage } from "@tedix/db/queries/work-items/work-cost-queries";
import {
	RUNNER_BEDROCK_EXCLUDES,
	summarizeRunnerBedrock,
} from "../../lib/runner-bedrock-spend";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getRunnerRules } from "@tedix/db/queries/runner-rules";
import { implement } from "@orpc/server";
import { dispatcherHealthContract } from "@tedix/api-contract/contracts/dispatcher-health";
import {
	GatewayVerificationGrantSchema,
	SupervisorActivitySchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { isMachineWriteTool } from "@tedix/api-contract/schemas/machines";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	RUNNER_AWAKE_SLOT_MS,
	RUNNER_HOUR_MS,
	RUNNER_MINUTE_MS,
	type ListRunnerThroughputResultSchema,
	type RunnerThroughputSnapshot,
} from "@tedix/api-contract/schemas/runner-throughput";
import {
	readRunnerThroughput,
	saveRunnerThroughput,
} from "@tedix/db/queries/runner-throughput";
import type { z } from "zod";
import type { DispatcherHealthReportRow } from "@tedix/db/schema/dispatcher-health";
import {
	getDispatcherHealthSettings,
	listDispatcherHealthReports,
	listDispatcherWorkReferences,
	upsertDispatcherHealthReport,
} from "@tedix/db/queries/work-items/dispatcher-health";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import {
	listRecentRoutingDecisions,
	listRoutingPicksSince,
} from "@tedix/db/queries/routing-mode";
import { reportRoutePicks } from "@tedix/api-contract/utils/route-picks";
import { listLiveWorkDeployments } from "@tedix/db/queries/work-items/events";
import { subscribeToChangeSignal } from "../../services/work-change-signal";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { machineReporterAccount } from "./machines-principal";
import { verifiedExternalAgent } from "./work-items-principal";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";

const os = implement(dispatcherHealthContract)
	.$context<BaseContext>()
	.use(withAuth);

function toReport(
	row: DispatcherHealthReportRow,
	now: Date,
	staleAfterSeconds: number,
) {
	const ageSeconds = Math.max(
		0,
		Math.floor((now.getTime() - Date.parse(row.reportedAt)) / 1_000),
	);
	return {
		reporterId: row.reporterId,
		executor: row.executor,
		lane: row.lane,
		running: row.running,
		observedAt: row.observedAt,
		reportedAt: row.reportedAt,
		lastAdmissionAt: row.lastAdmissionAt,
		duty: row.duty ?? null,
		machineName: row.machineName ?? null,
		cliVersion: row.cliVersion,
		machineWriteEnabled: row.machineTools?.some(isMachineWriteTool) ?? null,
		topReason:
			row.topReason === null || row.topReasonCount === null
				? null
				: { reason: row.topReason, count: row.topReasonCount },
		ageSeconds,
		staleAfterSeconds,
		stale: ageSeconds > staleAfterSeconds,
	};
}

/**
 * A stale lane whose machine still sends fresh reports was retired: its
 * supervisor no longer runs it. A stale lane on a silent machine may still be
 * live, so it stays `retired: false`.
 */
function withRetiredLanes<T extends { reporterId: string; stale: boolean }>(
	reports: T[],
): (T & { retired: boolean })[] {
	const reporting = new Set(
		reports.filter((row) => !row.stale).map((row) => row.reporterId),
	);
	return reports.map((row) => ({
		...row,
		retired: row.stale && reporting.has(row.reporterId),
	}));
}

const reportProcedure = os.report
	.use(withAuthorization("tedis:update", "work:write"))
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const now = new Date();
		// A report that names its machine also records the account that sent it:
		// only that account may later claim the machine's tool calls.
		// A caller whose account cannot be resolved still reports its health.
		const reportedBy = input.machineName
			? await machineReporterAccount(context, orgId).catch(() => null)
			: null;
		const row = await upsertDispatcherHealthReport(context.db, {
			orgId,
			reporterId: input.reporterId,
			executor: input.executor,
			lane: input.lane,
			running: input.running,
			observedAt: input.observedAt,
			reportedAt: now.toISOString(),
			lastAdmissionAt: input.lastAdmissionAt,
			topReason: input.topReason?.reason ?? null,
			topReasonCount: input.topReason?.count ?? null,
			duty: input.duty ?? null,
			machineName: input.machineName ?? null,
			cliVersion: input.cliVersion ?? null,
			machineTools: input.machineTools ?? null,
			reportedBy,
			rulesSkillId: input.rulesSkillId ?? null,
		});
		announceCommittedSupervisorChange(orgId);
		const settings = await getDispatcherHealthSettings(context.db, orgId);
		return toReport(row, now, settings.reportStaleAfterSeconds);
	});

const rulesProcedure = os.getRunnerRules
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		requireOrgId(context);
		return { rules: await getRunnerRules(context.db) };
	});

const getRunnerPolicy = os.getRunnerPolicy
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const [current] = isD1CoreStore(context.env)
			? []
			: await listRunnerPolicyRevisions(context.db, organizationId, 1);
		return current
			? { current }
			: { current: null, inherited: platformRunnerPolicy };
	});

const policyHistory = os.listRunnerPolicyRevisions
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		if (isD1CoreStore(context.env)) return { revisions: [] };
		return {
			revisions: await listRunnerPolicyRevisions(
				context.db,
				organizationId,
				input.limit,
				input.beforeRevision,
			),
		};
	});

async function requireOwner(
	context: Parameters<typeof requireOrgId>[0],
	allowMachineWritesAdmin = false,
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
	if (
		!subject ||
		member?.status !== "active" ||
		(member.role !== "owner" &&
			!(
				allowMachineWritesAdmin &&
				member.role === "admin" &&
				!context.externalAgentPrincipalId
			))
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

/** What an administrator may change: add own key providers, or the machine write setting. */
function administratorMayApply(
	currentPolicy: OrganizationRunnerPolicy | undefined,
	policy: OrganizationRunnerPolicy,
) {
	const {
		machineWriteMode: previousMode,
		providers: previousProviders,
		...previous
	} = currentPolicy ?? platformRunnerPolicy;
	const { machineWriteMode, providers, ...next } = policy;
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
	return (
		stableStringify(previous) === stableStringify(next) &&
		(changesMachineWrites || addsOwnKeys)
	);
}

const setRunnerPolicy = os.setRunnerPolicy
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId, updatedBy, role } = await requireOwner(
			context,
			true,
		);
		if (isD1CoreStore(context.env))
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Runner policy requires the Postgres core store",
			});
		const policy = input.policy;
		const conflict = () =>
			baseErrorConstructors.CONFLICT({
				message:
					"Runner policy changed. Read its current revision before saving again.",
			});
		if (role === "admin") {
			const [current] = await listRunnerPolicyRevisions(
				context.db,
				organizationId,
				1,
			);
			if ((current?.revision ?? 0) !== input.expectedRevision) throw conflict();
			if (!administratorMayApply(current?.policy, policy))
				throw baseErrorConstructors.FORBIDDEN({
					message:
						"Administrators can add key providers and change machine write tools.",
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
		return revision;
	});

const restoreRunnerProviders = os.restoreRunnerProviders
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		if (context.externalAgentPrincipalId)
			throw baseErrorConstructors.FORBIDDEN({
				message:
					"Only a signed-in organization owner or admin can restore providers",
			});
		const { organizationId, updatedBy, role } = await requireOwner(
			context,
			true,
		);
		if (isD1CoreStore(context.env))
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Runner policy requires the Postgres core store",
			});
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
		return saved;
	});

const importOpenCodeGateways = os.importOpenCodeGateways
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		if (
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			context.externalAgentSessionId ||
			context.externalAgentClientRecordId
		)
			throw baseErrorConstructors.FORBIDDEN({
				message: "A signed-in administrator must import gateways.",
			});
		const { organizationId, updatedBy } = await requireOwner(context, true);
		const masterKey = context.env.SECRETS_MASTER_KEY;
		if (isD1CoreStore(context.env) || !masterKey)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Gateway import is unavailable for this organization.",
			});

		const conflict = () =>
			baseErrorConstructors.CONFLICT({
				message:
					"Provider settings changed. Refresh the page before importing again.",
			});
		const [current] = await listRunnerPolicyRevisions(
			context.db,
			organizationId,
			1,
		);
		if ((current?.revision ?? 0) !== input.expectedRevision) throw conflict();
		const policy = current?.policy ?? platformRunnerPolicy;
		const providers = { ...effectiveProviders(policy) };
		const newSecrets = [];
		for (const { name, baseUrl, models, key } of input.gateways) {
			const id = gatewayProviderId(name);
			if (!id)
				throw baseErrorConstructors.BAD_REQUEST({
					message: "Use a provider name with letters or digits.",
				});
			if (Object.hasOwn(providers, id))
				throw baseErrorConstructors.BAD_REQUEST({
					message: "Each imported gateway needs a unique provider name.",
				});
			const suffix = crypto.randomUUID().replaceAll("-", "").toUpperCase();
			const keySecretRef = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_KEY_${suffix}`;
			// A gateway goes live only after its own test call passes, as for the
			// dialogs; a failed or refused test saves it turned off.
			const tested = await probeGateway({
				baseUrl,
				apiKey: key,
				model: Object.keys(models)[0],
				guard: providerTestGuard({
					db: context.db,
					env: context.env,
					organizationId,
					providers,
					providerId: null,
				}),
			}).catch(() => null);
			providers[id] = {
				name,
				kind: "gateway",
				enabled: tested?.call.ok === true,
				billing: "Your own gateway: it bills you, Tedix adds no fee",
				gateway: { type: "openai-compatible", baseUrl, keySecretRef },
				efforts: [],
				models,
			};
			newSecrets.push({
				name: keySecretRef,
				encryptedValue: await encryptSecret(masterKey, organizationId, key),
				hint: generateSecretHint(key),
			});
		}
		const saved = await appendRunnerPolicyRevision(context.db, {
			organizationId,
			expectedRevision: input.expectedRevision,
			policy: { ...policy, providers },
			updatedAt: new Date().toISOString(),
			updatedBy,
			reason: "Imported OpenCode gateways",
			newSecrets,
		});
		if (!saved) throw conflict();
		return saved;
	});

/**
 * A saved own-key or gateway secret. A server without the master key fails
 * as unavailable, so its fault is not reported as the organization's key.
 */
async function savedKeySecret(
	context: BaseContext,
	organizationId: string,
	secretRef: string,
	missingMessage: string,
) {
	const secret = await readKeySecret(
		{
			db: context.db,
			masterKey: context.env.SECRETS_MASTER_KEY,
			organizationId,
		},
		{ secretRef },
	);
	if (secret.kind === "no_master_key")
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: KEY_SECRETS_UNAVAILABLE_MESSAGE,
		});
	if (secret.kind === "missing")
		throw baseErrorConstructors.NOT_FOUND({ message: missingMessage });
	return secret.value;
}

async function probeOrganizationGateway(
	context: BaseContext,
	organizationId: string,
	{ baseUrl, secretRef, headerSecretRefs }: ReturnType<typeof gatewayEndpoint>,
	model: string | undefined,
	missingSecretMessage: string,
) {
	const apiKey = await savedKeySecret(
		context,
		organizationId,
		secretRef,
		missingSecretMessage,
	);
	const extra = await resolveGatewayHeaders(
		context.db,
		context.env.SECRETS_MASTER_KEY!,
		organizationId,
		headerSecretRefs,
	);
	if (!extra.ok)
		throw baseErrorConstructors.NOT_FOUND({
			message: `The ${extra.missing} header is missing. In Settings > Providers, choose Replace key for this gateway and enter the ${extra.missing} header again.`,
		});
	const providers = await getOrganizationProviders(context.db, organizationId);
	const providerId =
		Object.entries(providers).find(
			([, provider]) =>
				provider.gateway &&
				gatewayEndpoint(provider.gateway).secretRef === secretRef,
		)?.[0] ?? null;
	const { refused: _refused, ...result } = await probeGateway({
		baseUrl,
		apiKey,
		extraHeaders: extra.headers,
		model,
		providerId: providerId ?? undefined,
		guard: providerTestGuard({
			db: context.db,
			env: context.env,
			organizationId,
			providers,
			providerId,
		}),
	});
	return result;
}

const testRunnerGateway = os.testRunnerGateway
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = await requireOwner(context);
		const endpoint = gatewayEndpoint(input.gateway);
		return probeOrganizationGateway(
			context,
			organizationId,
			endpoint,
			input.model,
			"The gateway key is missing. In Settings > Providers, choose Replace key for this gateway.",
		);
	});

const verifySavedGateway = os.verifySavedGateway
	.use(withAuthorization("tedis:read", "work:write"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const agent = await verifiedExternalAgent(context, organizationId);
		const denied = () =>
			baseErrorConstructors.FORBIDDEN({
				message: "No gateway fixture is granted.",
			});
		if (!agent || agent.ownerBound) throw denied();
		const org = await getOrganizationById(context.db, organizationId);
		const grant = GatewayVerificationGrantSchema.safeParse(
			org?.metadata?.gatewayVerification,
		);
		if (!grant.success || grant.data.principalId !== agent.executor.id)
			throw denied();
		const model = grant.data.fixtures[input.providerId];
		if (!model) throw denied();
		const providers = await getOrganizationProviders(
			context.db,
			organizationId,
		);
		const modelRef = `${input.providerId}/${model}`;
		const gateway = gatewayForModelRef(providers, modelRef);
		if (!gateway) throw denied();
		const result = await probeOrganizationGateway(
			context,
			organizationId,
			gateway,
			gateway.model,
			"The test fixture's gateway credential is unavailable.",
		);
		return {
			status: result.status,
			modelRef,
			listedModelCount: result.models.length,
			ok: result.call.ok,
			latencyMs: result.call.latencyMs,
		};
	});

const testProviderKey = os.testProviderKey
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId, role } = await requireOwner(context, true);
		const secretRef = input.apiKey.secretRef;
		if (role === "admin" && !/^PROVIDER_[0-9A-F]{32}_KEY$/.test(secretRef))
			throw baseErrorConstructors.FORBIDDEN({
				message: "Administrators can test newly added key providers.",
			});
		const secret = await savedKeySecret(
			context,
			organizationId,
			secretRef,
			`Save the key first: the organization secret ${secretRef} does not exist`,
		);
		const providers = await getOrganizationProviders(
			context.db,
			organizationId,
		);
		const [providerId, provider] =
			Object.entries(providers).find(
				([, candidate]) => candidate.apiKey?.secretRef === secretRef,
			) ?? [];
		// A Bedrock key is tested on a model it has turned on, else the
		// catalog's first Bedrock model.
		const model =
			input.model ??
			(input.apiKey.vendor === "aws-bedrock"
				? bedrockKeyTestModel(
						provider?.models,
						(
							await getPublishedModelCatalog(context.db).catch(() => null)
						)?.entries.find((entry) => entry.provider === "aws-bedrock")
							?.modelId,
					)
				: undefined);
		const { refused: _refused, ...result } = await runProviderKeyTest({
			apiKey: input.apiKey,
			secret,
			model,
			guard: providerTestGuard({
				db: context.db,
				env: context.env,
				organizationId,
				providers,
				providerId: providerId ?? null,
			}),
		});
		return result;
	});

const listProviderKeyModels = os.listProviderKeyModels
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = await requireOwner(context);
		const providers = await getOrganizationProviders(
			context.db,
			organizationId,
		);
		const apiKey = providers[input.providerId]?.apiKey;
		if (!apiKey)
			throw baseErrorConstructors.NOT_FOUND({
				message: "This own-key provider is no longer saved.",
			});
		const secret = await savedKeySecret(
			context,
			organizationId,
			apiKey.secretRef,
			"The saved key is unavailable. Check the key in Providers.",
		);
		return { models: await listVendorModels({ apiKey, secret }) };
	});

const getProviderKeySpend = os.getProviderKeySpend
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		const since = providerKeySpendMonthStart();
		const providers = await getOrganizationProviders(
			context.db,
			organizationId,
		);
		type Attribution = ReturnType<typeof providerKeySpendAttribution>;
		const keyed = Object.entries(providers).flatMap<
			Attribution & { providerId: string }
		>(([providerId, provider]) => {
			if (provider.kind === "api_key" && provider.apiKey) {
				return [
					{
						providerId,
						...providerKeySpendAttribution(
							providers,
							providerId,
							provider.apiKey,
						),
					},
				];
			}
			if (provider.kind === "gateway" && providerId.startsWith("gateway/"))
				return [
					{
						providerId,
						provider: "tenant" as const,
						providerResource: null,
						gatewayProviderId: providerId,
					},
				];
			return [];
		});
		const [checks, spend] = await Promise.all([
			listProviderConnectionChecks(context.db, organizationId),
			Promise.all(
				keyed.map(async ({ providerId, ...attribution }) => {
					const usage = await listProviderKeyUsage(context.db, {
						organizationId,
						...attribution,
						since,
					});
					// The totals are the sum of the same rows the chart and table show.
					const byDay = new Map<string, { costUsd: number; calls: number }>();
					const byModel = new Map<
						string,
						{ tokens: number; calls: number; costUsd: number }
					>();
					for (const r of usage) {
						const d = byDay.get(r.day) ?? { costUsd: 0, calls: 0 };
						d.costUsd += r.costUsd;
						d.calls += r.calls;
						byDay.set(r.day, d);
						const m = byModel.get(r.model) ?? {
							tokens: 0,
							calls: 0,
							costUsd: 0,
						};
						m.tokens += r.tokens;
						m.calls += r.calls;
						m.costUsd += r.costUsd;
						byModel.set(r.model, m);
					}
					return {
						providerId,
						costUsd: usage.reduce((n, r) => n + r.costUsd, 0),
						calls: usage.reduce((n, r) => n + r.calls, 0),
						...(await lastProviderKeyCalls(context.db, {
							organizationId,
							...attribution,
							since,
						})),
						daily: [...byDay]
							.map(([day, v]) => ({ day, ...v }))
							.sort((a, b) => a.day.localeCompare(b.day)),
						models: [...byModel]
							.map(([model, v]) => ({ model, ...v }))
							.sort((a, b) => b.costUsd - a.costUsd),
					};
				}),
			),
		]);
		const runner = await readRunnerUsage(context.db, {
			orgId: organizationId,
			from: since,
			to: new Date().toISOString(),
			hourly: false,
		});
		return {
			since,
			checks,
			providers: spend,
			excludes: [...RUNNER_BEDROCK_EXCLUDES],
			runnerBedrock: summarizeRunnerBedrock(runner.groups),
		};
	});

export const listDispatcherHealthProcedure = os.list
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		const now = new Date();
		const orgId = requireOrgId(context);
		const [rows, { reportStaleAfterSeconds: staleAfterSeconds }, [policy]] =
			await Promise.all([
				listDispatcherHealthReports(context.db, orgId),
				getDispatcherHealthSettings(context.db, orgId),
				isD1CoreStore(context.env)
					? []
					: listRunnerPolicyRevisions(context.db, orgId, 1),
			]);
		const reports = withRetiredLanes(
			rows.map((row) => toReport(row, now, staleAfterSeconds)),
		);
		const fresh = reports.filter(
			(row) =>
				!row.stale &&
				now.getTime() - Date.parse(row.observedAt) <= staleAfterSeconds * 1000,
		);
		const ids = fresh.flatMap(({ duty }) => [
			...(duty?.activity?.current.map(({ id }) => id) ?? []),
			...(duty?.activity?.hostedSessions?.map(({ id }) => id) ?? []),
			...(duty?.activity?.waiting.map(({ id }) => id) ?? []),
			...(duty?.activity?.lastCompleted
				? [duty.activity.lastCompleted.id]
				: []),
			...(duty?.skips?.entries.map(({ workItemId }) => workItemId) ?? []),
		]);
		const work = new Map(
			(await listDispatcherWorkReferences(context.db, orgId, ids)).map(
				(row) => [row.id, row],
			),
		);
		for (const report of reports) {
			const duty = report.duty;
			if (!duty) continue;
			if (duty.skips) {
				const observedAt = Date.parse(duty.skips.observedAt);
				if (
					report.running &&
					fresh.includes(report) &&
					observedAt <= now.getTime() &&
					now.getTime() - observedAt <= staleAfterSeconds * 1000
				) {
					const entries = duty.skips.entries.filter(
						({ workItemId }) =>
							work.get(workItemId)?.disposition === "accepted",
					);
					const dropped = duty.skips.entries.length - entries.length;
					duty.skips = {
						...duty.skips,
						entries,
						...(typeof duty.skips.total === "number"
							? { total: Math.max(entries.length, duty.skips.total - dropped) }
							: {}),
					};
				} else {
					duty.skips = undefined;
				}
			}
			const activity = duty.activity;
			if (!activity) continue;
			const acceptedWork = <Ref extends { id: string }>(ref: Ref) => {
				const row = work.get(ref.id);
				return row?.disposition === "accepted"
					? [
							{
								...ref,
								priority: row.priority,
								title: row.title.slice(0, 200) || undefined,
							},
						]
					: [];
			};
			const completed =
				activity.lastCompleted && work.get(activity.lastCompleted.id);
			const last = SupervisorActivitySchema.shape.lastCompleted.safeParse(
				completed?.disposition === "completed"
					? {
							id: completed.id,
							title: completed.title.slice(0, 200) || undefined,
							completedAt: completed.completedAt,
						}
					: null,
			);
			report.duty = {
				...duty,
				activity: {
					...activity,
					current: activity.current.flatMap(acceptedWork),
					hostedSessions: activity.hostedSessions?.flatMap(acceptedWork),
					waiting: activity.waiting.flatMap(acceptedWork),
					lastCompleted: last.success ? last.data : null,
				},
			};
		}
		return {
			reportedAt: now.toISOString(),
			currentRoutingRevision: policy?.revision ?? 0,
			data: reports,
		};
	});

const watchSupervisor = os.watchSupervisor
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async function* ({ context, signal }) {
		const subscription = await subscribeToChangeSignal(context.env, {
			supervisorOrgId: requireOrgId(context),
		});
		if (!subscription)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Live supervisor updates are unavailable",
			});
		try {
			yield "connected" as const;
			// Recheck session permissions periodically by letting the browser reconnect.
			const deadline = Date.now() + 120_000;
			while (Date.now() < deadline) {
				const wake = await subscription.next(
					Math.min(25_000, deadline - Date.now()),
					signal,
				);
				if (wake === "closed") return;
				yield wake === "changed"
					? ("changed" as const)
					: ("heartbeat" as const);
			}
		} finally {
			subscription.close();
		}
	});

const getSupervisorActivity = os.getSupervisorActivity
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const now = new Date();
		const until = now.toISOString();
		const since = input.since ?? `${until.slice(0, 10)}T00:00:00.000Z`;
		const sinceMs = Date.parse(since);
		const nowMs = now.getTime();
		if (sinceMs < nowMs - 48 * 60 * 60_000 || sinceMs > nowMs)
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Choose a start within the last 48 hours",
			});
		const organizationId = requireOrgId(context);
		const [deployments, decisions] = await Promise.all([
			listLiveWorkDeployments(context.db, organizationId, since, until),
			listRecentRoutingDecisions(context.db, { organizationId, limit: 30 }),
		]);
		return {
			...deployments,
			routing: decisions.flatMap((row) =>
				row.workItemId
					? [
							{
								id: row.id,
								at: row.createdAt,
								workItemId: row.workItemId,
								title: row.workTitle ?? "Work Item",
								decisionModel: row.model,
								executor: row.executor,
								likelihood: row.likelihood,
							},
						]
					: [],
			),
		};
	});

const reportRunnerThroughput = os.reportRunnerThroughput
	.use(withAuthorization("tedis:update", "work:write"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		if (
			input.hours.some(
				({ hour }) =>
					hour < now - 7 * 24 * RUNNER_HOUR_MS || hour > now + 5 * 60_000,
			)
		)
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Throughput hours must be recent",
			});
		await saveRunnerThroughput(context.db, organizationId, input);
		return { recorded: true as const };
	});

type ThroughputHour = z.infer<
	typeof ListRunnerThroughputResultSchema
>["hours"][number];
const counterKeys = [
	"events",
	"outcomes",
	"workTypes",
	"skipReasons",
	"deferralReasons",
	"routes",
] as const;

function topRunnerReasons(counts: ThroughputHour["skipReasons"]) {
	return Object.fromEntries(
		Object.entries(counts)
			.sort(([a, first], [b, second]) => second - first || a.localeCompare(b))
			.slice(0, 5),
	);
}

function reportRunnerWindow(
	rows: { hour: Date; snapshot: Pick<RunnerThroughputSnapshot, "minutes"> }[],
	now: number,
	windowMinutes: number,
): NonNullable<z.infer<typeof ListRunnerThroughputResultSchema>["window"]> {
	const since =
		Math.floor((now - windowMinutes * RUNNER_MINUTE_MS) / RUNNER_MINUTE_MS) *
		RUNNER_MINUTE_MS;
	const events = { routed: 0, admitted: 0, settled: 0, "run-failed": 0 };
	const reasons = new Map<string, number>();
	let worktreeLockWaitMs = 0;
	let sourceLockWaitMs = 0;
	for (const { hour, snapshot } of rows)
		for (const [key, minute] of Object.entries(snapshot.minutes ?? {})) {
			const start = hour.getTime() + Number(key) * RUNNER_MINUTE_MS;
			if (start < since || start > now) continue;
			for (const [event, count] of Object.entries(minute.events))
				events[event as keyof typeof events] += count;
			for (const [reason, count] of Object.entries(minute.reasons))
				reasons.set(reason, (reasons.get(reason) ?? 0) + count);
			worktreeLockWaitMs = Math.max(
				worktreeLockWaitMs,
				minute.worktreeLockWaitMs ?? 0,
			);
			sourceLockWaitMs = Math.max(
				sourceLockWaitMs,
				minute.sourceLockWaitMs ?? 0,
			);
		}
	return {
		minutes: windowMinutes,
		since: new Date(since).toISOString(),
		until: new Date(now).toISOString(),
		events,
		topReasons: [...reasons]
			.sort(([a, first], [b, second]) => second - first || a.localeCompare(b))
			.slice(0, 5)
			.map(([reason, count]) => ({ reason, count })),
		maxWorktreeLockWaitSeconds: Math.round(worktreeLockWaitMs / 100) / 10,
		maxSourceLockWaitSeconds: Math.round(sourceLockWaitMs / 100) / 10,
	};
}

export const listRunnerThroughput = os.listRunnerThroughput
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		const end = (Math.floor(now / RUNNER_HOUR_MS) + 1) * RUNNER_HOUR_MS;
		const hoursSince = end - input.hours * RUNNER_HOUR_MS;
		const windowSince = input.windowMinutes
			? Math.floor(
					(now - input.windowMinutes * RUNNER_MINUTE_MS) / RUNNER_HOUR_MS,
				) * RUNNER_HOUR_MS
			: hoursSince;
		const [allRows, picks] = await Promise.all([
			readRunnerThroughput(
				context.db,
				organizationId,
				input.machineName,
				new Date(Math.min(hoursSince, windowSince)),
				new Date(end),
			),
			listRoutingPicksSince(context.db, {
				organizationId,
				since: new Date(end - input.hours * RUNNER_HOUR_MS).toISOString(),
				limit: 5000,
			}),
		]);
		const rows = allRows.filter(({ hour }) => hour.getTime() >= hoursSince);
		const byHour = new Map<number, { mask: bigint; result: ThroughputHour }>();
		for (const { hour, snapshot } of rows) {
			const time = hour.getTime();
			let bucket = byHour.get(time);
			if (!bucket) {
				bucket = {
					mask: 0n,
					result: {
						hourStartedAt: hour.toISOString(),
						awakeSeconds: 0,
						events: {},
						outcomes: {},
						workTypes: {},
						skipReasons: {},
						deferralReasons: {},
						routes: {},
					},
				};
				byHour.set(time, bucket);
			}
			bucket.mask |= BigInt(`0x${snapshot.awakeMask}`);
			for (const key of counterKeys) {
				const target: Record<string, number> = bucket.result[key];
				for (const [label, count] of Object.entries(snapshot[key]))
					target[label] = (target[label] ?? 0) + count;
			}
		}
		return {
			machineName: input.machineName,
			routePicks: reportRoutePicks(picks),
			...(input.windowMinutes
				? { window: reportRunnerWindow(allRows, now, input.windowMinutes) }
				: {}),
			hours: [...byHour.values()].map(({ result, mask }) => ({
				...result,
				skipReasons: topRunnerReasons(result.skipReasons),
				deferralReasons: topRunnerReasons(result.deferralReasons),
				awakeSeconds:
					(mask.toString(2).match(/1/g)?.length ?? 0) *
					(RUNNER_AWAKE_SLOT_MS / 1000),
			})),
		};
	});

export const dispatcherHealthContractRouter = os.router({
	watchSupervisor,
	getSupervisorActivity,
	reportRunnerThroughput,
	listRunnerThroughput,
	report: reportProcedure,
	list: listDispatcherHealthProcedure,
	getRunnerRules: rulesProcedure,
	getRunnerPolicy,
	listRunnerPolicyRevisions: policyHistory,
	setRunnerPolicy,
	restoreRunnerProviders,
	importOpenCodeGateways,
	testRunnerGateway,
	verifySavedGateway,
	testProviderKey,
	listProviderKeyModels,
	getProviderKeySpend,
});
