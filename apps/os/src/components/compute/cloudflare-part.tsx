import type {
	CloudflareUsage,
	CloudflareUsageSchema,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type * as z from "zod";
import { LoadError } from "@/components/kumo/alert";

export type CloudflareRead = UseQueryResult<
	z.infer<typeof CloudflareUsageSchema>
>;

/**
 * The Cloudflare figures load by themselves, after the rest of the page. Only
 * platform operators have any, so the waiting and error texts name no provider.
 */
export function CloudflarePart({
	read,
	children,
}: {
	read: CloudflareRead;
	children: (usage: CloudflareUsage) => ReactNode;
}) {
	if (read.isLoading)
		return (
			<p role="status" className="py-2 type-tedix-body text-kumo-subtle">
				Loading provider bills…
			</p>
		);
	if (read.isError)
		return (
			<LoadError
				title="Provider bills could not be loaded"
				error={read.error}
				onRetry={() => void read.refetch()}
			/>
		);
	return read.data?.cloudflare ? children(read.data.cloudflare) : null;
}
