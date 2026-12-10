import type { AuditConnectionProviderSettingsOutput } from "@tedix/api-contract/schemas/connections";
import { useMutation } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { providerAuditMutationOptions } from "@/lib/os-query-options";

/** Checks provider settings (scopes, redirect and endpoint URLs) on demand. */
export function ProviderAuditPanel() {
	const audit = useMutation(providerAuditMutationOptions());
	const result: AuditConnectionProviderSettingsOutput | undefined = audit.data;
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
				<Alert variant="destructive">
					<AlertTitle>Audit failed</AlertTitle>
					<AlertDescription>
						{audit.error instanceof Error
							? audit.error.message
							: "Could not run the audit."}
					</AlertDescription>
				</Alert>
			) : null}
			{result && result.issues.length === 0 ? (
				<Alert>
					<AlertTitle>No problems found</AlertTitle>
					<AlertDescription>
						Checked {result.summary.total} providers.
					</AlertDescription>
				</Alert>
			) : null}
			{result && result.issues.length > 0 ? (
				<ul className="space-y-2" aria-label="Audit findings">
					{result.issues.map((issue) => (
						<li key={`${issue.appId}:${issue.code}`}>
							<Text weight="semibold">
								{issue.appId} · {issue.severity}
							</Text>
							<Text tone="secondary">{issue.message}</Text>
						</li>
					))}
				</ul>
			) : null}
		</section>
	);
}
