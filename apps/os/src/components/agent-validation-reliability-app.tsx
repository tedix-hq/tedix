import { LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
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
				<LoadingArea label="Loading validation metrics" />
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
					<dl className="grid gap-3 sm:grid-cols-2">
						<div>
							<dt>Availability</dt>
							<dd className="text-xl font-semibold tabular-nums">
								{formatPercentPoints(data.availabilityPercent)}
							</dd>
						</div>
						<div>
							<dt>Average latency</dt>
							<dd className="text-xl font-semibold tabular-nums">
								{formatCount(data.avgLatencyMs)} ms
							</dd>
						</div>
					</dl>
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
