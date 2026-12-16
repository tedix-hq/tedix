import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Card } from "@/components/kumo/card";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatPercent } from "@/lib/format";
import {
	catalogAppChangelogQueryOptions,
	catalogDriftReportsQueryOptions,
	catalogToolTestStatsQueryOptions,
	catalogToolTestsQueryOptions,
} from "@/lib/query-options/apps";
import { relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function QualitySection({
	id,
	title,
	summary,
	children,
}: {
	id: string;
	title: string;
	summary?: string;
	children: React.ReactNode;
}) {
	return (
		<section
			aria-labelledby={id}
			className="border-kumo-line border-t p-4 first:border-t-0"
		>
			<div className="mb-3 flex min-w-0 flex-wrap items-baseline justify-between gap-2">
				<Text as="h3" id={id} role="section" weight="semibold" className="m-0">
					{title}
				</Text>
				{summary ? (
					<Text as="span" role="label" tone="secondary">
						{summary}
					</Text>
				) : null}
			</div>
			{children}
		</section>
	);
}

function QualityMessage({ children }: { children: React.ReactNode }) {
	return (
		<Text as="p" role="label" tone="secondary" className="m-0">
			{children}
		</Text>
	);
}

function ToolTestsSection({ catalogAppId }: { catalogAppId: string }) {
	const tests = useQuery(catalogToolTestsQueryOptions(catalogAppId));
	const stats = useQuery(catalogToolTestStatsQueryOptions());
	const rows = tests.data?.tests ?? [];
	const passed = rows.filter((test) => test.success).length;
	const summary = [
		rows.length > 0
			? `${formatPercent(passed / rows.length)} of last ${rows.length} passed`
			: null,
		stats.data && stats.data.totalTests > 0
			? `${formatPercent(stats.data.overallSuccessRate)} across the catalog`
			: null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<QualitySection
			id="catalog-quality-tests-heading"
			title="Tool tests"
			summary={summary || undefined}
		>
			{tests.isError ? (
				<LoadError
					title="Tool test results could not be loaded"
					error={tests.error}
					onRetry={() => tests.refetch()}
					retrying={tests.isFetching}
				/>
			) : tests.isPending ? (
				<ListSkeleton rows={2} rowClassName="h-10" />
			) : rows.length === 0 ? (
				<QualityMessage>No tool tests have run for this app.</QualityMessage>
			) : (
				<Collection appearance="inline" aria-label="Recent tool tests">
					{rows.map((test) => (
						<li
							key={test.id}
							className="flex min-w-0 items-start justify-between gap-2 py-2 first:pt-0 last:pb-0"
						>
							<div className="min-w-0">
								<Text
									as="code"
									role="label"
									tone="mono"
									className="[overflow-wrap:anywhere]"
								>
									{test.toolName}
								</Text>
								<Text
									as="p"
									role="caption"
									tone="secondary"
									className="m-0 [overflow-wrap:anywhere]"
								>
									{relativeTime(test.testedAt)}
									{test.latencyMs != null ? ` · ${test.latencyMs}ms` : ""}
									{test.errorMessage ? ` · ${test.errorMessage}` : ""}
								</Text>
							</div>
							<Badge variant={test.success ? "success" : "error"}>
								{test.success ? "Passed" : "Failed"}
							</Badge>
						</li>
					))}
				</Collection>
			)}
		</QualitySection>
	);
}

function DriftSection({ catalogAppId }: { catalogAppId: string }) {
	const drift = useQuery(catalogDriftReportsQueryOptions(catalogAppId));
	const reports = drift.data?.reports ?? [];
	return (
		<QualitySection id="catalog-quality-drift-heading" title="Drift reports">
			{drift.isError ? (
				<LoadError
					title="Drift reports could not be loaded"
					error={drift.error}
					onRetry={() => drift.refetch()}
					retrying={drift.isFetching}
				/>
			) : drift.isPending ? (
				<ListSkeleton rows={2} rowClassName="h-10" />
			) : reports.length === 0 ? (
				<QualityMessage>No upstream drift reported.</QualityMessage>
			) : (
				<Collection appearance="inline" aria-label="Drift reports">
					{reports.map((report) => (
						<li
							key={report.id}
							className="min-w-0 space-y-1 py-2 first:pt-0 last:pb-0"
						>
							<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
								<Text
									as="span"
									role="label"
									className="[overflow-wrap:anywhere]"
								>
									{report.summary}
								</Text>
								<Badge variant={report.resolvedAt ? "secondary" : "warning"}>
									{report.resolvedAt ? "Resolved" : "Open"}
								</Badge>
							</div>
							<Text as="p" role="caption" tone="secondary" className="m-0">
								{report.addedTools} added · {report.removedTools} removed ·{" "}
								{report.changedTools} changed · checked{" "}
								{relativeTime(report.checkedAt)}
							</Text>
						</li>
					))}
				</Collection>
			)}
		</QualitySection>
	);
}

function describeChange(change: {
	changeType: string;
	fieldName: string | null;
	oldValue: string | null;
	newValue: string | null;
	versionBefore: string | null;
	versionAfter: string | null;
}): string {
	if (change.changeType === "version_bump") {
		return `Version ${change.versionBefore ?? "?"} → ${change.versionAfter ?? "?"}`;
	}
	const field = change.fieldName ?? "app";
	if (change.changeType === "updated") {
		return `Updated ${field}: ${change.oldValue ?? "—"} → ${change.newValue ?? "—"}`;
	}
	const value = change.newValue ?? change.oldValue;
	return `${change.changeType === "added" ? "Added" : "Removed"} ${field}${value ? `: ${value}` : ""}`;
}

function ChangelogSection({ catalogAppId }: { catalogAppId: string }) {
	const changelog = useQuery(catalogAppChangelogQueryOptions(catalogAppId));
	const changes = changelog.data?.changes ?? [];
	return (
		<QualitySection id="catalog-quality-changelog-heading" title="Changelog">
			{changelog.isError ? (
				<LoadError
					title="The changelog could not be loaded"
					error={changelog.error}
					onRetry={() => changelog.refetch()}
					retrying={changelog.isFetching}
				/>
			) : changelog.isPending ? (
				<ListSkeleton rows={2} rowClassName="h-10" />
			) : changes.length === 0 ? (
				<QualityMessage>No recorded changes.</QualityMessage>
			) : (
				<Collection appearance="inline" aria-label="Recent changes">
					{changes.map((change) => (
						<li key={change.id} className="min-w-0 py-2 first:pt-0 last:pb-0">
							<Text
								as="p"
								role="label"
								className="m-0 [overflow-wrap:anywhere]"
							>
								{describeChange(change)}
							</Text>
							<Text as="p" role="caption" tone="secondary" className="m-0">
								{relativeTime(change.detectedAt)}
							</Text>
						</li>
					))}
				</Collection>
			)}
		</QualitySection>
	);
}

/**
 * Read-only quality view of one catalog app. The four endpoints require
 * `apps:read`, and drift reports additionally `catalog:manage`, so the panel
 * renders only for callers holding both and issues no request otherwise.
 */
export function CatalogQualityPanel({
	catalogAppId,
}: {
	catalogAppId: string;
}) {
	const context = useOsOperationalContext();
	const permissions = context.data?.authority.permissions ?? [];
	if (
		!permissions.includes("apps:read") ||
		!permissions.includes("catalog:manage")
	) {
		return null;
	}
	return (
		<Card size="sm" aria-label="Quality" className="gap-0 overflow-hidden p-0">
			<ToolTestsSection catalogAppId={catalogAppId} />
			<DriftSection catalogAppId={catalogAppId} />
			<ChangelogSection catalogAppId={catalogAppId} />
		</Card>
	);
}
