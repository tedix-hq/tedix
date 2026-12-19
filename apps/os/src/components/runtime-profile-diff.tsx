import { useQuery } from "@tanstack/react-query";
import type { RuntimeProfile } from "@tedix/api-contract/schemas/control-plane";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { PolicyDiffList } from "@/components/tedi-policy-history";
import { formatCount } from "@/lib/format";
import { runtimeProfileDiffQueryOptions } from "@/lib/query-options/tedis";

export function RuntimeProfileDiff({
	from,
	to,
}: {
	from: RuntimeProfile;
	to: RuntimeProfile;
}) {
	const diff = useQuery(runtimeProfileDiffQueryOptions(from.id, to.id));
	const label = `Changes from version ${formatCount(from.version)} to version ${formatCount(to.version)}`;
	return (
		<section aria-label={label} className="grid min-w-0 gap-1.5">
			<Text as="span" role="label" tone="secondary">
				{label}
			</Text>
			{diff.isPending ? (
				<div role="status" aria-label="Loading changes">
					<ListSkeleton rows={1} />
				</div>
			) : diff.isError ? (
				<LoadError
					title="The changes could not be loaded"
					error={diff.error}
					onRetry={() => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList changes={diff.data.changes} />
			)}
		</section>
	);
}
