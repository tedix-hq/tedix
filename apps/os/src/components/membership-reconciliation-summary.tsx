import { useQuery } from "@tanstack/react-query";
import type { MembershipDivergence } from "@tedix/api-contract/schemas/organization";
import { LoadError } from "@/components/kumo/alert";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { membershipReconciliationQueryOptions } from "@/lib/query-options/admin";

/** Members in D1 that Descope lacks, and Descope users D1 lacks. */
export function summarizeDivergences(divergences: MembershipDivergence[]) {
	return {
		missing: divergences.filter((item) => item.kind === "missing_descope")
			.length,
		extra: divergences.filter((item) => item.kind === "missing_d1").length,
		other: divergences.filter(
			(item) => item.kind !== "missing_descope" && item.kind !== "missing_d1",
		).length,
	};
}

/** Read-only comparison of D1 and Descope membership. Repair is not offered. */
export function MembershipReconciliationSummary({
	organizationId,
}: {
	organizationId: string;
}) {
	const query = useQuery({
		...membershipReconciliationQueryOptions({ organizationId }),
		staleTime: 60_000,
	});

	return (
		<Card aria-label="Membership check">
			<CardHeader>
				<CardTitle>Membership check</CardTitle>
				<CardDescription>
					Compares team membership and roles with the team's sign-in accounts.
					Read only.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{query.isPending ? (
					<div
						role="status"
						aria-label="Checking membership"
						className="grid grid-cols-3 gap-4"
					>
						{[0, 1, 2].map((index) => (
							<div key={index} aria-hidden="true" className="space-y-2">
								<Skeleton className="h-4 w-28 max-w-full" />
								<Skeleton className="h-6 w-8" />
							</div>
						))}
					</div>
				) : query.isError ? (
					<LoadError
						title="Membership check unavailable"
						error={query.error}
						onRetry={() => query.refetch()}
						retrying={query.isFetching}
					/>
				) : (
					<Body report={query.data} />
				)}
			</CardContent>
		</Card>
	);
}

function Body({
	report,
}: {
	report: {
		matchedCount?: number | undefined;
		divergences: MembershipDivergence[];
	};
}) {
	const { missing, extra, other } = summarizeDivergences(report.divergences);
	if (report.divergences.length === 0) {
		return (
			<Text tone="secondary">
				No differences found
				{report.matchedCount !== undefined
					? `: ${report.matchedCount} matched`
					: ""}
				.
			</Text>
		);
	}
	const stats: Array<[string, number | undefined]> = [
		["Matched", report.matchedCount],
		["Missing sign-in accounts", missing],
		["Sign-in accounts without a team member", extra],
	];
	return (
		<div className="space-y-2">
			<dl className="grid grid-cols-3 gap-4">
				{stats.map(([label, value]) => (
					<div key={label}>
						<dt className="text-kumo-subtle type-tedix-label">{label}</dt>
						<dd className="font-semibold type-tedix-metric">{value ?? "—"}</dd>
					</div>
				))}
			</dl>
			{other > 0 ? (
				<Text tone="secondary">
					{other} more with a difference in identity, role, or status.
				</Text>
			) : null}
			<Text tone="secondary">
				Use <code>members.getMembershipReconciliation</code> to find the
				affected accounts. Confirm their team access before running a membership
				repair.
			</Text>
		</div>
	);
}
