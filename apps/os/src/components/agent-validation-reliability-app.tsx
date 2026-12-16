import { LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatCount, formatPercentPoints } from "@/lib/format";
import { appAnalyticsRange } from "@/lib/query-options/apps";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

export function AgentValidationReliabilityApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const { data: context } = useOsOperationalContext();
	const authorized =
		context?.organization.id === organizationId &&
		context.authority.permissions.includes("analytics:read");
	const [range] = useState(appAnalyticsRange);
	const { data, isPending, error, refetch, isRefetching } = useQuery({
		...osQuery.analytics.getExternalAgentValidationSlo.queryOptions({
			input: range,
		}),
		enabled: authorized,
	});

	if (!authorized) return null;

	return (
		<SettingsSection
			heading="Credential validation reliability"
			headingId="agent-validation-reliability"
			description="External agent credential checks over the last 30 days."
		>
			{isPending ? (
				<div role="status" aria-label="Loading validation metrics">
					<ListSkeleton rows={1} rowClassName="h-20" />
				</div>
			) : error ? (
				<LoadError
					title="Validation metrics couldn't be loaded"
					error={error}
					onRetry={refetch}
					retrying={isRefetching}
				/>
			) : !data || data.status === "query_unavailable" ? (
				<Text as="p" tone="secondary">
					Validation metrics are temporarily unavailable.
				</Text>
			) : !data.configured ? (
				<Text as="p" tone="secondary">
					Validation metrics are not configured.
				</Text>
			) : !data.hasData ? (
				<Text as="p" tone="secondary">
					No credential validations were recorded in this period.
				</Text>
			) : (
				<>
					<MetricGrid appearance="bounded" columns={2}>
						<MetricItem
							emphasis="dialog"
							label="Availability"
							value={formatPercentPoints(data.availabilityPercent)}
						/>
						<MetricItem
							emphasis="dialog"
							label="Average latency"
							value={`${formatCount(data.avgLatencyMs)} ms`}
						/>
					</MetricGrid>
					<Text as="p" tone="secondary">
						{formatCount(data.totalValidations)} checks ·{" "}
						{formatCount(data.successfulValidations)} successful ·{" "}
						{formatCount(data.inactiveValidations)} inactive credentials ·{" "}
						{formatCount(data.unavailableValidations)} unavailable
					</Text>
				</>
			)}
		</SettingsSection>
	);
}
