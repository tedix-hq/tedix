/**
 * Which adapters use which secrets, read from the adapter-bindings endpoints.
 *
 * Both lines show safe metadata only (secret names and config paths); the
 * endpoints never return secret values.
 */

import { useQueries, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";

const STALE_MS = 30_000;

/** Under an app secret: the adapters of this app that bind it. */
export function SecretAdapterUsage({
	appId,
	secretId,
}: {
	appId: string;
	secretId: string;
}) {
	const usage = useQuery({
		...osQuery.adapterBindings.listAdaptersUsingSecret.queryOptions({
			input: { secretId, secretScope: "app" },
		}),
		staleTime: STALE_MS,
	});
	const adapterIds = [...new Set(usage.data?.adapterIds)];
	const adapters = useQueries({
		queries: adapterIds.map((adapterId) =>
			osQuery.appAdapters.get.queryOptions({
				input: { appId, adapterId },
				select: (adapter) => adapter.displayName || adapter.name,
				staleTime: STALE_MS,
			}),
		),
	});

	if (usage.isError || adapters.some((adapter) => adapter.isError)) {
		return <UsageLine>Adapter use could not be read.</UsageLine>;
	}
	if (usage.isPending || adapters.some((adapter) => adapter.isPending)) {
		return <UsageLine>Checking which adapters use it…</UsageLine>;
	}
	if (adapterIds.length === 0) {
		return <UsageLine>Not used by any adapter.</UsageLine>;
	}
	return (
		<UsageLine>
			Used by {adapters.map((adapter) => adapter.data).join(", ")}
		</UsageLine>
	);
}

/** Under an adapter: the secrets bound to its config paths. */
export function AdapterBoundSecrets({ adapterId }: { adapterId: string }) {
	const bindings = useQuery({
		...osQuery.adapterBindings.listByAdapter.queryOptions({
			input: { adapterId },
		}),
		staleTime: STALE_MS,
	});

	if (bindings.isPending) {
		return <UsageLine>Loading bound secrets…</UsageLine>;
	}
	if (bindings.isError) {
		return <UsageLine>Bound secrets could not be read.</UsageLine>;
	}
	if (bindings.data.bindings.length === 0) {
		return <UsageLine>No secrets bound.</UsageLine>;
	}
	return (
		<ul aria-label="Bound secrets" className="m-0 list-none p-0">
			{bindings.data.bindings.map((binding) => (
				<li key={binding.id}>
					<Text as="span" role="label" tone="mono">
						{binding.configPath}
					</Text>
					<Text as="span" role="label" tone="secondary">
						{" ← "}
						{binding.secretName ?? "Deleted secret"}
						{binding.secretScope === "organization" ? " (organization)" : ""}
					</Text>
				</li>
			))}
		</ul>
	);
}

function UsageLine({ children }: { children: ReactNode }) {
	return (
		<Text as="p" role="label" tone="secondary" className="m-0">
			{children}
		</Text>
	);
}
