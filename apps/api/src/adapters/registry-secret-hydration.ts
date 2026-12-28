import {
	getRequiredBindings,
	setByPath,
	validateBindings,
} from "@tedix/api-contract/schemas/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import type { DbClient } from "@tedix/db/client";
import { getUniqueSecretIds } from "@tedix/db/queries/app-adapter-secret-bindings/mutations";
import {
	fetchAppSecretsForHydration,
	fetchOrgSecretsForHydration,
	getBindingsBatch,
} from "@tedix/db/queries/app-adapter-secret-bindings/reads";
import { getAppById } from "@tedix/db/queries/app-records";
import type { AppAdapter } from "@tedix/db/schema/adapters";
import type { AppAdapterSecretBinding } from "@tedix/db/schema/app-adapter-secret-bindings";
import {
	decryptAppSecret,
	decryptSecret,
} from "@tedix/db/utils/secrets-encryption";

import { safeExceptionTopology } from "../lib/safe-log-metadata";

type SecretHydrationFailureStage =
	| "fetch_bindings"
	| "batch_fetch_secrets"
	| "decrypt_app_secret"
	| "decrypt_org_secret";

function logSecretHydrationFailure(
	stage: SecretHydrationFailureStage,
	error: unknown,
): void {
	console.error({
		component: "api.adapter-registry",
		event: "adapter_secret_hydration_failed",
		stage,
		exception: safeExceptionTopology(error),
	});
}

/**
 * Batch-load and decrypt secrets by scope, then apply them to each adapter's
 * config. Mark adapters unhealthy when required bindings are missing.
 */
export async function hydrateAdapterSecrets(
	db: DbClient,
	env: Partial<Pick<CloudflareEnv, "SECRETS_MASTER_KEY" | "ENVIRONMENT">>,
	adapters: AppAdapter[],
	appId: string,
): Promise<AppAdapter[]> {
	const masterKey = env.SECRETS_MASTER_KEY;

	// No master key = skip hydration (secrets unavailable)
	if (!masterKey) {
		console.warn(
			"[AdapterRegistry] SECRETS_MASTER_KEY not available, skipping secret hydration",
		);
		return adapters;
	}

	if (adapters.length === 0) {
		return adapters;
	}

	// STEP 1: Fetch all bindings for all adapters (1 query)
	const adapterIds = adapters.map((a) => a.id);
	let bindingsMap: Map<string, AppAdapterSecretBinding[]>;

	try {
		bindingsMap = await getBindingsBatch(db, appId, adapterIds);
	} catch (error) {
		logSecretHydrationFailure("fetch_bindings", error);
		// Continue with empty map - adapters will use configs as-is
		return adapters;
	}

	// STEP 2: Collect unique secret IDs by scope
	const { appSecretIds, orgSecretIds } = getUniqueSecretIds(bindingsMap);

	// STEP 3: Batch fetch and decrypt secrets
	const appSecretsMap = new Map<string, string>();
	const orgSecretsMap = new Map<string, string>();

	try {
		// Fetch app secrets
		if (appSecretIds.length > 0) {
			const appSecretsDecrypted = await batchDecryptAppSecrets(
				db,
				appId,
				appSecretIds,
				masterKey,
			);
			for (const [id, value] of appSecretsDecrypted) {
				appSecretsMap.set(id, value);
			}
		}

		// Fetch org secrets (need orgId from app record)
		if (orgSecretIds.length > 0) {
			const app = await getAppById(db, appId);
			if (app?.organizationId) {
				const orgSecretsDecrypted = await batchDecryptOrgSecrets(
					db,
					app.organizationId,
					orgSecretIds,
					masterKey,
				);
				for (const [id, value] of orgSecretsDecrypted) {
					orgSecretsMap.set(id, value);
				}
			}
		}
	} catch (error) {
		logSecretHydrationFailure("batch_fetch_secrets", error);
		// Continue with empty maps - individual adapters will handle missing secrets
	}

	// STEP 4: Inject decrypted values into adapter configs
	const hydratedAdapters = adapters.map((adapter) => {
		const bindings = bindingsMap.get(adapter.id) || [];

		if (bindings.length === 0) {
			// No bindings = check if adapter requires any via ADAPTER_TYPE_SPECS
			const requiredBindings = getRequiredBindings(
				adapter.adapterType as AdapterType,
			);
			if (requiredBindings.length > 0) {
				// Adapter has required bindings but none configured
				return {
					...adapter,
					config: {
						...adapter.config,
						_healthStatus: "unhealthy",
						_healthReason: `Missing required bindings: ${requiredBindings.map((b) => b.configKey).join(", ")}`,
					},
				};
			}
			// No required bindings, return as-is
			return adapter;
		}

		// Clone config for mutation
		const config = { ...adapter.config } as Record<string, unknown>;
		const hydratedBindings: Record<string, string | undefined> = {};
		const missingRequired: string[] = [];

		// Apply each binding
		for (const binding of bindings) {
			// Get decrypted secret from appropriate map
			const secretValue =
				binding.secretScope === "app"
					? appSecretsMap.get(binding.secretId)
					: orgSecretsMap.get(binding.secretId);

			if (secretValue !== undefined) {
				// Inject into config using dot notation
				setByPath(config, binding.configPath, secretValue);
				hydratedBindings[binding.configPath] = secretValue;

				if (env.ENVIRONMENT === "development") {
					console.log(
						`[AdapterRegistry] Hydrated binding → ${adapter.adapterType}.${binding.configPath}`,
					);
				}
			} else {
				// Check if this configPath is required
				const requiredBindings = getRequiredBindings(
					adapter.adapterType as AdapterType,
				);
				const isRequired = requiredBindings.some(
					(b) => b.configKey === binding.configPath,
				);
				if (isRequired) {
					missingRequired.push(binding.configPath);
					console.warn(
						`[AdapterRegistry] Required secret missing for binding: ${binding.configPath} (adapter ${adapter.id})`,
					);
				}
			}
		}

		// Validate using ADAPTER_TYPE_SPECS
		const validationResult = validateBindings(
			adapter.adapterType as AdapterType,
			hydratedBindings,
			{ includeWarnings: env.ENVIRONMENT === "development" },
		);

		if (validationResult.warnings.length > 0) {
			console.warn(
				`[AdapterRegistry] Adapter ${adapter.id} warnings:`,
				validationResult.warnings,
			);
		}

		// Mark adapter unhealthy if required secrets missing
		if (missingRequired.length > 0 || !validationResult.valid) {
			const allMissing = [
				...missingRequired,
				...validationResult.missing,
			].filter((v, i, a) => a.indexOf(v) === i); // deduplicate

			return {
				...adapter,
				config: {
					...config,
					_healthStatus: "unhealthy",
					_healthReason: `Missing required bindings: ${allMissing.join(", ")}`,
				},
			};
		}

		return {
			...adapter,
			config,
		};
	});

	return hydratedAdapters;
}

/**
 * Batch decrypt app secrets by ID
 * Returns map: secretId → decrypted value
 */
async function batchDecryptAppSecrets(
	db: DbClient,
	appId: string,
	secretIds: string[],
	masterKey: string,
): Promise<Map<string, string>> {
	const secrets = await fetchAppSecretsForHydration(db, appId, secretIds);

	const decryptedMap = new Map<string, string>();

	await Promise.all(
		secrets.map(async (secret) => {
			try {
				const decrypted = await decryptAppSecret(
					masterKey,
					appId,
					secret.encryptedValue,
				);
				decryptedMap.set(secret.id, decrypted);
			} catch (error) {
				logSecretHydrationFailure("decrypt_app_secret", error);
			}
		}),
	);

	return decryptedMap;
}

/**
 * Batch decrypt org secrets by ID
 * Returns map: secretId → decrypted value
 */
async function batchDecryptOrgSecrets(
	db: DbClient,
	orgId: string,
	secretIds: string[],
	masterKey: string,
): Promise<Map<string, string>> {
	const secrets = await fetchOrgSecretsForHydration(db, orgId, secretIds);

	const decryptedMap = new Map<string, string>();

	await Promise.all(
		secrets.map(async (secret) => {
			try {
				const decrypted = await decryptSecret(
					masterKey,
					orgId,
					secret.encryptedValue,
				);
				decryptedMap.set(secret.id, decrypted);
			} catch (error) {
				logSecretHydrationFailure("decrypt_org_secret", error);
			}
		}),
	);

	return decryptedMap;
}
