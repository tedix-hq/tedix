import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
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
	const adapters = useInfiniteQuery({
		...osQuery.appAdapters.list.infiniteOptions({
			input: (offset: number) => ({ appId, offset }),
			initialPageParam: 0,
			getNextPageParam: ({ pagination }) =>
				pagination.hasMore ? pagination.offset + pagination.limit : undefined,
		}),
		enabled: adapterIds.length > 0,
		staleTime: STALE_MS,
	});
	const { data, fetchNextPage, hasNextPage, isFetching, isError } = adapters;
	const namesById = new Map(
		data?.pages.flatMap((page) =>
			page.data.map((adapter) => [
				adapter.id,
				adapter.displayName || adapter.name,
			]),
		),
	);
	const names = adapterIds.map((id) => namesById.get(id));
	const hasMissingNames = names.includes(undefined);
	useEffect(() => {
		if (data && hasMissingNames && hasNextPage && !isFetching && !isError) {
			void fetchNextPage({ cancelRefetch: false });
		}
	}, [data, fetchNextPage, hasMissingNames, hasNextPage, isFetching, isError]);

	if (usage.isError || (hasMissingNames && isError)) {
		const failed = usage.isError ? usage : adapters;
		return (
			<UsageError
				label="Adapter use could not be read."
				retrying={failed.isFetching}
				onRetry={() => void failed.refetch()}
			/>
		);
	}
	if (
		usage.isPending ||
		(hasMissingNames && (adapters.isPending || hasNextPage || isFetching))
	) {
		return <UsageLoading label="Checking which adapters use it…" />;
	}
	if (adapterIds.length === 0) {
		return <UsageLine>Not used by any adapter.</UsageLine>;
	}
	if (hasMissingNames) {
		return (
			<UsageError
				label="Adapter use could not be read."
				retrying={adapters.isFetching}
				onRetry={() => void adapters.refetch()}
			/>
		);
	}
	return <UsageLine>Used by {names.join(", ")}</UsageLine>;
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
		return <UsageLoading label="Loading bound secrets…" />;
	}
	if (bindings.isError) {
		return (
			<UsageError
				label="Bound secrets could not be read."
				retrying={bindings.isFetching}
				onRetry={() => void bindings.refetch()}
			/>
		);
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

function UsageLoading({ label }: { label: string }) {
	return (
		<div role="status" aria-busy="true" aria-label={label}>
			<Skeleton className="h-4 w-48 max-w-full" />
		</div>
	);
}

function UsageError({
	label,
	retrying,
	onRetry,
}: {
	label: string;
	retrying: boolean;
	onRetry: () => void;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<UsageLine>{label}</UsageLine>
			<Button
				type="button"
				size="xs"
				variant="outline"
				onClick={onRetry}
				disabled={retrying}
				aria-busy={retrying}
			>
				{retrying ? "Trying again…" : "Try again"}
			</Button>
		</div>
	);
}
