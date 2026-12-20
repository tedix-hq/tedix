import { useQuery } from "@tanstack/react-query";
import type {
	MemoryHealthFinding,
	MemoryHealthFindingSample,
	MemoryHealthFindings,
} from "@tedix/api-contract/schemas/memory-graph";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOsFormattingPreferences } from "@/lib/format";
import { memoryHealthFindingsQueryOptions } from "@/lib/query-options/memory";
import { absoluteTime } from "@/lib/time";
import {
	type FindingContext,
	findingHeadline,
	graphLayerStatus,
	SampleGroup,
} from "./memory-health-finding-details";

/** Whitespace-only differences must not split one line into two. */
export function collapseWhitespace(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

const FINDING_ACTIONS: Record<MemoryHealthFinding["kind"], string> = {
	unused: "Archive them, or check why no tedi reaches for them.",
	stale_in_use: "Re-verify these first: tedis are acting on them today.",
	duplicate: "Keep the current one and archive the rest.",
	contradiction: "Decide which side is true and supersede the other.",
	orphan: "Link them to what they explain, or archive them.",
};

function MemoryHealthFindingItem({
	finding,
	context,
}: {
	finding: MemoryHealthFinding;
	context: FindingContext;
}) {
	useOsFormattingPreferences();
	const groups = new Map<string, MemoryHealthFindingSample[]>();
	for (const sample of finding.samples) {
		const key = collapseWhitespace(sample.text);
		const group = groups.get(key);
		if (group) group.push(sample);
		else groups.set(key, [sample]);
	}

	return (
		<li
			data-slot="memory-health-finding"
			data-kind={finding.kind}
			className="flex min-w-0 flex-col gap-1 px-3 py-2.5"
		>
			<span className="flex flex-wrap items-center gap-2">
				<Text
					as="strong"
					role="body"
					weight="medium"
					tone="strong"
					className="min-w-0"
				>
					{findingHeadline(finding, context)}
				</Text>
				<Badge variant={finding.count === 0 ? "success" : "warning"}>
					{finding.count === 0 ? "Clear" : "Review"}
				</Badge>
			</span>
			{finding.count > 0 ? (
				<>
					<Text role="label" tone="secondary" className="m-0">
						{FINDING_ACTIONS[finding.kind]}
						{finding.samples.length < finding.count
							? ` Showing ${finding.samples.length}.`
							: ""}
					</Text>
					<ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
						{[...groups.values()].map((samples) => (
							<SampleGroup
								key={`${finding.kind}:${samples[0]!.factId}`}
								samples={samples}
							/>
						))}
					</ul>
				</>
			) : null}
		</li>
	);
}

function MemoryHealthFindingsList({ data }: { data: MemoryHealthFindings }) {
	useOsFormattingPreferences();
	const layer = graphLayerStatus(data.graphLayer);
	return (
		<>
			<Collection aria-label="Memory health findings">
				{data.findings.map((finding) => (
					<MemoryHealthFindingItem
						key={finding.kind}
						finding={finding}
						context={data}
					/>
				))}
				<li
					data-slot="memory-graph-layer"
					className="flex min-w-0 flex-col gap-1 px-3 py-2.5"
				>
					<span className="flex flex-wrap items-center gap-2">
						<Text as="strong" role="body" weight="medium" tone="strong">
							Memory map
						</Text>
						<Badge variant={layer.variant}>{layer.label}</Badge>
					</span>
					<Text role="label" tone="secondary" className="m-0">
						{layer.detail}
					</Text>
				</li>
			</Collection>
			<Text role="label" tone="secondary" className="m-0">
				Counts stop at 500. Checked {absoluteTime(data.checkedAt)} against
				active facts only.
			</Text>
		</>
	);
}

export function MemoryHealthFindingsSection() {
	const findings = useQuery({
		...memoryHealthFindingsQueryOptions(),
		staleTime: 5 * 60_000,
	});
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Memory health</SectionTitle>
					<SectionDescription>
						What to clean up so tedis act on facts that are current, sourced,
						and consistent.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{findings.isPending && <ListSkeleton rows={3} />}
			{findings.isError && (
				<LoadError
					title="Memory health findings are unavailable"
					error={findings.error}
					onRetry={() => {
						void findings.refetch();
					}}
					retrying={findings.isFetching}
				/>
			)}
			{findings.data && <MemoryHealthFindingsList data={findings.data} />}
		</PageSection>
	);
}
