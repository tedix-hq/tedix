import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { listProviderKeyModels as listVendorModels } from "../../services/provider-key-models";
import { readProviderKeySpendReport } from "../../services/provider-key-spend-report";
import { testProviderKey as runProviderKeyTest } from "../../services/provider-key-test";
import { bedrockKeyTestModel } from "../../services/provider-key-test-models";
import { providerTestRecorder } from "../../services/provider-test-result";
import { providerTestGuard } from "../../services/provider-test-guard";
import { requireOrgId } from "../org-scope";
import {
	withAuthorization,
	withPrivateBillingFigures,
} from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { requireOwner } from "./runner-policy-procedures";
import { savedKeySecret } from "./runner-saved-key-secret";

export const testProviderKey = os.testProviderKey
	.use(withAuthorization("settings:manage", "work:write"))
	.handler(async ({ context, input }) => {
		const { organizationId, role } = await requireOwner(context, true);
		const secretRef = input.apiKey.secretRef;
		if (role === "admin" && !/^PROVIDER_[0-9A-F]{32}_KEY$/.test(secretRef))
			throw baseErrorConstructors.FORBIDDEN({
				message: "Administrators can test newly added key providers.",
			});
		const providers = await getOrganizationProviders(
			context.db,
			organizationId,
		);
		const [providerId, provider] =
			Object.entries(providers).find(
				([, candidate]) => candidate.apiKey?.secretRef === secretRef,
			) ?? [];
		const record = await providerTestRecorder(
			context.db,
			organizationId,
			providerId ?? null,
			(saved) =>
				stableStringify(saved.apiKey) === stableStringify(input.apiKey),
		);
		const secret = await savedKeySecret(
			context,
			organizationId,
			secretRef,
			`Save the key first: the organization secret ${secretRef} does not exist`,
		);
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
		const { refused, ...result } = await runProviderKeyTest({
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
		if (!refused) await record(result.ok);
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
	.use(withPrivateBillingFigures)
	.use(withAuthorization(["tedis:read", "billing:read"], "work:read"))
	.handler(({ context, input }) =>
		readProviderKeySpendReport(context.db, requireOrgId(context), input),
	);
