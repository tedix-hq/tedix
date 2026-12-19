import { useMutation } from "@tanstack/react-query";
import type { AuditConnectionProviderSettingsOutput } from "@tedix/api-contract/schemas/connection-provider-audit";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { providerAuditMutationOptions } from "@/lib/query-options/connections";

const severityDisplay = {
	critical: { label: "Critical", variant: "error", rank: 0 },
	warning: { label: "Warning", variant: "warning", rank: 1 },
	info: { label: "Info", variant: "info", rank: 2 },
} as const;

/** Checks provider settings (scopes, redirect and endpoint URLs) on demand. */
export function ProviderAuditPanel() {
	const audit = useMutation(providerAuditMutationOptions());
	const result = audit.data;
	return (
		<section aria-label="Provider setup audit" className="space-y-3">
			<div className="flex items-center justify-between gap-3">
				<div>
					<Text weight="semibold">Provider setup audit</Text>
					<Text tone="secondary">
						Finds missing scopes and redirect problems in provider settings.
					</Text>
				</div>
				<Button
					variant="outline"
					loading={audit.isPending}
					onClick={() => audit.mutate()}
				>
					Run audit
				</Button>
			</div>
			{audit.isError ? (
				<LoadError
					title="Provider settings could not be checked"
					error={audit.error}
					onRetry={() => audit.mutate()}
				/>
			) : null}
			{result ? <ProviderAuditResults result={result} /> : null}
		</section>
	);
}

function ProviderAuditResults({
	result,
}: {
	result: AuditConnectionProviderSettingsOutput;
}) {
	const { summary } = result;
	const providerNames = new Map(
		result.apps.map(({ appId, name }) => [appId, name]),
	);
	const issues = result.issues.toSorted(
		(a, b) =>
			severityDisplay[a.severity].rank - severityDisplay[b.severity].rank,
	);
	return (
		<>
			<Text tone="secondary">
				{summary.critical} critical · {summary.warning}{" "}
				{summary.warning === 1 ? "warning" : "warnings"} · {summary.info} info
			</Text>
			{issues.length === 0 ? (
				<Alert>
					<AlertTitle>No problems found</AlertTitle>
					<AlertDescription>
						Checked {summary.total}{" "}
						{summary.total === 1 ? "provider" : "providers"}.
					</AlertDescription>
				</Alert>
			) : (
				<ul className="space-y-2" aria-label="Audit findings">
					{issues.map((issue) => {
						const { label, variant } = severityDisplay[issue.severity];
						return (
							<li key={`${issue.appId}:${issue.code}`}>
								<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
									<Text weight="semibold">
										{providerNames.get(issue.appId) ?? issue.appId}
									</Text>
									<Badge variant={variant}>{label}</Badge>
								</div>
								<Text tone="secondary">{issue.message}</Text>
							</li>
						);
					})}
				</ul>
			)}
		</>
	);
}
