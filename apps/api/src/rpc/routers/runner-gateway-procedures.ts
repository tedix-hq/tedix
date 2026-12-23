import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	gatewayForModelRef,
	gatewayProviderId,
} from "@tedix/api-contract/utils/runner-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	encryptSecret,
	generateSecretHint,
} from "@tedix/db/utils/secrets-encryption";
import { resolveGatewayHeaders } from "../../services/provider-key-secrets";
import { probeGateway } from "../../services/gateway-probe";
import { providerTestGuard } from "../../services/provider-test-guard";
import {
	appendRunnerPolicyRevision,
	getOrganizationProviders,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { GatewayVerificationGrantSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { requireOrgId } from "../org-scope";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { type BaseContext } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { requireOwner } from "./runner-policy-procedures";
import { savedKeySecret } from "./runner-saved-key-secret";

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
 * Test a gateway with the organization's saved secrets. A saved secret goes
 * only to the address of a saved gateway that already uses it, so a test
 * cannot send another credential to an address the caller chooses; values
 * entered for a new gateway or key replace the secrets they name.
 */
async function probeOrganizationGateway(
	context: BaseContext,
	organizationId: string,
	{ baseUrl, secretRef, headerSecretRefs }: ReturnType<typeof gatewayEndpoint>,
	model: string | undefined,
	missingSecretMessage: string,
	entered: { key?: string; headers?: Record<string, string> } = {},
) {
	const providers = await getOrganizationProviders(context.db, organizationId);
	const savedHere = Object.entries(providers).flatMap(([id, provider]) => {
		if (!provider.gateway) return [];
		const saved = gatewayEndpoint(provider.gateway);
		return saved.baseUrl === baseUrl ? [{ id, ...saved }] : [];
	});
	const savedRefs = new Set(
		savedHere.flatMap((saved) => [
			saved.secretRef,
			...Object.values(saved.headerSecretRefs),
		]),
	);
	const savedHeaderRefs = Object.fromEntries(
		Object.entries(headerSecretRefs).filter(
			([name]) => entered.headers?.[name] === undefined,
		),
	);
	if (
		(entered.key === undefined && !savedRefs.has(secretRef)) ||
		Object.values(savedHeaderRefs).some((ref) => !savedRefs.has(ref))
	)
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"A saved secret can be tested only at the address of a saved gateway that uses it. Enter the key and headers to test a new address.",
		});
	const apiKey =
		entered.key ??
		(await savedKeySecret(
			context,
			organizationId,
			secretRef,
			missingSecretMessage,
		));
	const extra = await resolveGatewayHeaders(
		context.db,
		context.env.SECRETS_MASTER_KEY!,
		organizationId,
		savedHeaderRefs,
	);
	if (!extra.ok)
		throw baseErrorConstructors.NOT_FOUND({
			message: `The ${extra.missing} header is missing. In Settings > Providers, choose Replace key for this gateway and enter the ${extra.missing} header again.`,
		});
	const providerId =
		entered.key === undefined
			? (savedHere.find((saved) => saved.secretRef === secretRef)?.id ?? null)
			: null;
	const { refused: _refused, ...result } = await probeGateway({
		baseUrl,
		apiKey,
		extraHeaders: { ...extra.headers, ...entered.headers },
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
			{ key: input.key, headers: input.headers },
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
