import { useQuery } from "@tanstack/react-query";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function WorkItemRulesSection({ itemId }: { itemId: string }) {
	const matches = useQuery(
		osQuery.workItems.matchRules.queryOptions({ input: { id: itemId } }),
	);
	return (
		<Card render={<section />} aria-label="Incident rules">
			<CardHeader>
				<CardTitle>Incident rules</CardTitle>
				<CardDescription>
					Matches the Work Item title, description, accepted outcome, and kind.
				</CardDescription>
			</CardHeader>
			<CardContent>
				{matches.isPending ? (
					<WorkListSkeleton rows={1} label="Loading incident rules" />
				) : matches.isError ? (
					<WorkReadFailure
						title="Could not load incident rules"
						error={matches.error}
						onRetry={() => matches.refetch()}
						retrying={matches.isFetching}
					/>
				) : matches.data.rules.length === 0 ? (
					<Text as="p" tone="secondary">
						No incident rules match this Work Item.
					</Text>
				) : (
					<ul className="m-0 list-none divide-y divide-kumo-line p-0">
						{matches.data.rules.map((rule) => (
							<li
								key={`${rule.area.id}:${rule.id}`}
								className="space-y-1 wrap-anywhere py-3 first:pt-0 last:pb-0"
							>
								<Text as="h3" weight="medium">
									{sanitizeUntrustedText(rule.appliesWhen)}
								</Text>
								<Text as="p" role="caption" tone="secondary">
									{sanitizeUntrustedText(rule.area.name)} · {rule.id}
								</Text>
								<Text as="p" className="whitespace-pre-wrap">
									<strong>Check</strong> {sanitizeUntrustedText(rule.check)}
								</Text>
								<Text as="p" role="caption" tone="secondary">
									<strong>Matched by</strong>{" "}
									{sanitizeUntrustedText(rule.reasons.join(" · "))}
								</Text>
								{rule.sources.map((source, index) => (
									<Text
										as="p"
										role="caption"
										tone="secondary"
										key={`${source.label}:${index}`}
									>
										<strong>Source</strong>{" "}
										{sanitizeUntrustedText(
											[source.label, source.ref, source.date]
												.filter(Boolean)
												.join(" · "),
										)}
									</Text>
								))}
							</li>
						))}
					</ul>
				)}
			</CardContent>
		</Card>
	);
}
