import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { probeGateway } from "../../services/gateway-probe";
import { resolveGatewayHeaders } from "../../services/provider-key-secrets";
import { providerTestRecorder } from "../../services/provider-test-result";
import { providerTestGuard } from "../../services/provider-test-guard";
import { type BaseContext } from "../orpc";
import { savedKeySecret } from "./runner-saved-key-secret";

/**
 * Test a gateway with the organization's saved secrets. A saved secret goes
 * only to the address of a saved gateway that already uses it, so a test
 * cannot send another credential to an address the caller chooses; values
 * entered for a new gateway or key replace the secrets they name.
 */
export async function probeOrganizationGateway(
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
	const providerId =
		entered.key === undefined
			? (savedHere.find((saved) => saved.secretRef === secretRef)?.id ?? null)
			: null;
	const record = await providerTestRecorder(
		context.db,
		organizationId,
		entered.headers ? null : providerId,
		({ gateway }) =>
			gateway !== undefined &&
			stableStringify(gatewayEndpoint(gateway).headerSecretRefs) ===
				stableStringify(headerSecretRefs),
	);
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
	const { refused, ...result } = await probeGateway({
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
	// Without a model to call, only a refused key says anything about it.
	if (!refused && (result.call.model || result.status === "auth_failed"))
		await record(result.call.ok);
	return result;
}
