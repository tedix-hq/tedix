import { useQuery } from "@tanstack/react-query";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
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
		<PageSection aria-label="Incident rules">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Incident rules</SectionTitle>
					<SectionDescription>
						Matches the Work Item title, description, accepted outcome, and
						kind.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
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
				<Collection
					aria-label="Incident rules"
					className="[&>li]:px-4 [&>li]:py-3"
				>
					{matches.data.rules.map((rule) => (
						<li
							key={`${rule.area.id}:${rule.id}`}
							className="space-y-1 wrap-anywhere"
						>
							<Text as="h3">{sanitizeUntrustedText(rule.appliesWhen)}</Text>
							<Text as="p" role="label" tone="secondary">
								{sanitizeUntrustedText(rule.area.name)} · {rule.id}
							</Text>
							<Text as="p" className="whitespace-pre-wrap">
								<strong className="font-medium">Check</strong>{" "}
								{sanitizeUntrustedText(rule.check)}
							</Text>
							<Text as="p" role="label" tone="secondary">
								<strong className="font-medium">Matched by</strong>{" "}
								{sanitizeUntrustedText(rule.reasons.join(" · "))}
							</Text>
							{rule.sources.map((source, index) => (
								<Text
									as="p"
									role="label"
									tone="secondary"
									key={`${source.label}:${index}`}
								>
									<strong className="font-medium">Source</strong>{" "}
									{sanitizeUntrustedText(
										[source.label, source.ref, source.date]
											.filter(Boolean)
											.join(" · "),
									)}
								</Text>
							))}
						</li>
					))}
				</Collection>
			)}
		</PageSection>
	);
}
