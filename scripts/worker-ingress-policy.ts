import ingressPolicy from "./worker-ingress-policy.json";

export type WorkerIngressKind =
	| "public"
	| "application-authenticated"
	| "service-binding-only";

export interface WorkerIngressPolicy {
	app: string;
	kind: WorkerIngressKind;
	workersDev: boolean;
	previewUrls: boolean;
	reason: string;
}

/**
 * Reviewed ingress intent for every deployed Worker.
 *
 * `workersDev` and `previewUrls` are the effective production values after
 * Wrangler inheritance and defaults. A policy change is therefore a security
 * review, not a mechanical config refresh.
 */
export const WORKER_INGRESS_POLICY =
	ingressPolicy as readonly WorkerIngressPolicy[];

export interface WranglerIngressConfig {
	workers_dev?: boolean;
	preview_urls?: boolean;
	env?: { production?: WranglerIngressConfig };
}

export function parseCloudflareIngressConfig(
	source: string,
): WranglerIngressConfig {
	const block = source.match(
		/export const productionIngress\s*=\s*\{([\s\S]*?)\}\s*as const/,
	)?.[1];
	if (!block) {
		throw new Error(
			"cloudflare.config.ts must export literal productionIngress metadata",
		);
	}
	const boolean = (field: "workersDev" | "previewUrls"): boolean => {
		const value = block.match(
			new RegExp(`\\b${field}\\s*:\\s*(true|false)`),
		)?.[1];
		if (value === undefined) {
			throw new Error(`productionIngress.${field} must be a boolean literal`);
		}
		return value === "true";
	};
	return {
		workers_dev: boolean("workersDev"),
		preview_urls: boolean("previewUrls"),
	};
}

export function effectiveProductionIngress(config: WranglerIngressConfig): {
	workersDev: boolean;
	previewUrls: boolean;
} {
	const production = config.env?.production;
	const workersDev = production?.workers_dev ?? config.workers_dev ?? true;
	const previewUrls =
		production?.preview_urls ?? config.preview_urls ?? workersDev;
	return { workersDev, previewUrls };
}

export function validateWorkerIngressInventory(
	policies: readonly WorkerIngressPolicy[],
	configs: ReadonlyMap<string, WranglerIngressConfig>,
): string[] {
	const errors: string[] = [];
	const policyByApp = new Map<string, WorkerIngressPolicy>();
	for (const policy of policies) {
		if (policyByApp.has(policy.app)) {
			errors.push(`duplicate ingress policy for ${policy.app}`);
			continue;
		}
		policyByApp.set(policy.app, policy);
		if (policy.reason.trim() === "") {
			errors.push(`${policy.app} ingress reason must explain the policy`);
		}
		if (
			policy.kind === "service-binding-only" &&
			(policy.workersDev || policy.previewUrls)
		) {
			errors.push(
				`${policy.app} is service-binding-only but permits public or preview ingress`,
			);
		}
	}

	for (const [app, config] of configs) {
		const policy = policyByApp.get(app);
		if (!policy) {
			errors.push(`${app} has wrangler.jsonc but no ingress policy`);
			continue;
		}
		const effective = effectiveProductionIngress(config);
		if (effective.workersDev !== policy.workersDev) {
			errors.push(
				`${app} workers_dev is ${effective.workersDev}, policy requires ${policy.workersDev}`,
			);
		}
		if (effective.previewUrls !== policy.previewUrls) {
			errors.push(
				`${app} preview_urls is ${effective.previewUrls}, policy requires ${policy.previewUrls}`,
			);
		}
	}

	for (const app of policyByApp.keys()) {
		if (!configs.has(app)) errors.push(`${app} ingress policy is stale`);
	}
	return errors.sort();
}
