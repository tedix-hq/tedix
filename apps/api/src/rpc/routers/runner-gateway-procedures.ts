import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import {
	effectiveProviders,
	gatewayForModelRef,
	gatewayProviderId,
} from "@tedix/api-contract/utils/runner-providers";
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
import {
	appendRunnerPolicyRevision,
	getOrganizationProviders,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { readRunnerUsage } from "@tedix/db/queries/work-items/work-cost-queries";
import {
	RUNNER_BEDROCK_EXCLUDES,
	summarizeRunnerBedrock,
} from "../../lib/runner-bedrock-spend";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { GatewayVerificationGrantSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { requireOrgId } from "../org-scope";
import { verifiedExternalAgent } from "./work-items-principal";
import { type BaseContext } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { requireOwner } from "./runner-policy-procedures";

export const importOpenCodeGateways = os.importOpenCodeGateways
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

export const testRunnerGateway = os.testRunnerGateway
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

export const verifySavedGateway = os.verifySavedGateway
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

export const testProviderKey = os.testProviderKey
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

export const listProviderKeyModels = os.listProviderKeyModels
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

export const getProviderKeySpend = os.getProviderKeySpend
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
