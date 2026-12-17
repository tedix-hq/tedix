import {
	firstPartyReleaseHost,
	type FirstPartyRelease,
} from "@tedix/db/queries/catalog/catalog-mcp-auth";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { createCatalogScanFetch } from "../lib/catalog-internal-scan";

const MAX_HEALTH_BYTES = 16 * 1024;
const MAX_COMPARE_BYTES = 1024 * 1024;

type ReleaseEnv = Parameters<typeof createCatalogScanFetch>[1];

/** Called only after an authoritative scan over the platform-token binding. */
export async function verifyFirstPartyToolRelease(
	endpoint: string,
	env: ReleaseEnv,
): Promise<FirstPartyRelease | undefined> {
	const host = firstPartyReleaseHost(endpoint);
	if (
		!host ||
		!env.PLATFORM_SERVICE_TOKEN ||
		!createCatalogScanFetch(endpoint, env)
	)
		return;
	const binding = host === "builder.tedix.dev" ? env.CMS : env.MCP_SERVICE;
	if (!binding) return;
	try {
		const healthSignal = AbortSignal.timeout(10_000);
		const response = await binding.fetch(
			new Request(`https://${host}/health`, {
				headers: {
					Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
					"X-Service-Binding": "true",
				},
				redirect: "manual",
				signal: healthSignal,
			}),
		);
		if (!response.ok) return;
		const healthBytes = await readBytesCapped(
			response,
			MAX_HEALTH_BYTES,
			healthSignal,
		);
		if (healthBytes === null) return;
		const { deployedSha } = JSON.parse(
			new TextDecoder().decode(healthBytes),
		) as {
			deployedSha?: string;
		};
		if (!deployedSha || !/^[a-f0-9]{40}$/.test(deployedSha)) return;
		// Comparing SHA...main proves the deployed commit is an ancestor of main.
		const compareSignal = AbortSignal.timeout(10_000);
		const compare = await fetch(
			`https://api.github.com/repos/tedix-hq/tedix/compare/${deployedSha}...main?per_page=1`,
			{
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": "Tedix-catalog",
				},
				redirect: "manual",
				signal: compareSignal,
			},
		);
		if (!compare.ok) return;
		const compareBytes = await readBytesCapped(
			compare,
			MAX_COMPARE_BYTES,
			compareSignal,
		);
		if (compareBytes === null) return;
		const result = JSON.parse(new TextDecoder().decode(compareBytes)) as {
			status?: string;
			merge_base_commit?: { sha?: string };
		};
		if (
			!["ahead", "identical"].includes(result.status ?? "") ||
			result.merge_base_commit?.sha !== deployedSha
		)
			return;
		return { mcpServerUrl: endpoint, deployedSha };
	} catch {
		// Unavailable release proof retains the owner's review card.
		return;
	}
}
