import { Info } from "@phosphor-icons/react";
import type {
	MemoryHealthFinding,
	MemoryHealthFindingSample,
	MemoryHealthFindings,
} from "@tedix/api-contract/schemas/memory-graph";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime } from "@/lib/time";

export type FindingContext = Pick<
	MemoryHealthFindings,
	"unusedDays" | "staleDays" | "orphanWindow"
>;

/** "500+" when the server stopped counting at its cap. */
function findingCount(finding: MemoryHealthFinding): string {
	return `${formatCount(finding.count)}${finding.capped ? "+" : ""}`;
}

/** One plain-English sentence per finding; the number is always in it. */
export function findingHeadline(
	finding: MemoryHealthFinding,
	context: FindingContext,
): string {
	const n = findingCount(finding);
	const one = finding.count === 1 && !finding.capped;
	switch (finding.kind) {
		case "unused":
			return finding.count === 0
				? `Every fact has been used in the last ${context.unusedDays} days`
				: `${n} ${one ? "fact was" : "facts were"} not retrieved in the last ${context.unusedDays} days`;
		case "stale_in_use":
			return finding.count === 0
				? "No fact in use is overdue for a re-check"
				: `${n} ${one ? "fact is" : "facts are"} still being retrieved but not re-checked in ${context.staleDays} days`;
		case "duplicate":
			return finding.count === 0
				? "No topic has more than one current fact"
				: `${n} ${one ? "topic has" : "topics have"} more than one current fact`;
		case "contradiction":
			return finding.count === 0
				? "No two current facts contradict each other"
				: `${n} ${one ? "fact contradicts" : "facts contradict"} another current fact`;
		case "orphan":
			return finding.count === 0
				? `Every one of the ${formatCount(context.orphanWindow)} most recent facts is linked`
				: `${n} of the ${formatCount(context.orphanWindow)} most recently updated facts ${one ? "isn't" : "aren't"} linked to anything`;
	}
}

/** Names the graph layer for what it is: a projection of D1, never the record. */
export function graphLayerStatus(layer: MemoryHealthFindings["graphLayer"]): {
	label: string;
	detail: string;
	variant: "warning" | "success";
} {
	return layer.configured
		? {
				label: "Connected",
				detail:
					"The map is built from saved memories. Health checks use the saved records.",
				variant: "success",
			}
		: {
				label: "Paused",
				detail:
					"The map is paused. Your saved memories and health checks are unaffected.",
				variant: "warning",
			};
}

function provenanceLines(sample: MemoryHealthFindingSample): string[] {
	const lines: string[] = [];
	if (sample.source) lines.push(`Source: ${sample.source}`);
	if (sample.sourceUrl) lines.push(`Link: ${sample.sourceUrl}`);
	if (sample.sourceSessionId)
		lines.push(`Conversation: ${sample.sourceSessionId}`);
	return lines;
}

/** The evidence a fact carries, or the plain statement that it has none. */
function ProvenanceDetails({
	sample,
	showText = true,
}: {
	sample: MemoryHealthFindingSample;
	showText?: boolean;
}) {
	useOsFormattingPreferences();
	const lines = provenanceLines(sample);
	return (
		<>
			{showText && (
				<Text role="body" tone="strong" className="m-0 break-words">
					{sample.text}
				</Text>
			)}
			{lines.length > 0 ? (
				lines.map((line) => (
					<Text
						key={line}
						role="label"
						tone="secondary"
						className="m-0 break-all"
					>
						{line}
					</Text>
				))
			) : (
				<Text role="label" tone="warning" className="m-0">
					No source was recorded for this fact. Treat it as unverified.
				</Text>
			)}
			<Text role="label" tone="secondary" className="m-0">
				Confidence {formatPercent(sample.confidence)}
				{sample.reviewStatus ? ` · review: ${sample.reviewStatus}` : ""}
			</Text>
			<Text role="label" tone="secondary" className="m-0">
				{sample.createdAt
					? `Recorded ${absoluteTime(sample.createdAt)}`
					: "Record date unknown"}
				{" · "}
				{sample.lastVerifiedAt
					? `last verified ${absoluteTime(sample.lastVerifiedAt)}`
					: "never verified"}
				{" · "}
				{sample.lastAccessedAt
					? `last retrieved ${absoluteTime(sample.lastAccessedAt)}`
					: "never retrieved"}
			</Text>
		</>
	);
}

function WhyWeBelieveThis({ sample }: { sample: MemoryHealthFindingSample }) {
	return (
		<PopoverRoot>
			<PopoverTrigger
				render={
					<Button
						size="sm"
						variant="ghost"
						className="min-h-11"
						aria-label={`Why do we believe this: ${sample.text}`}
					/>
				}
			>
				<Info size={14} aria-hidden /> Why do we believe this?
			</PopoverTrigger>
			<PopoverContent
				align="start"
				aria-label="Why do we believe this"
				className="w-[min(22rem,calc(100vw-2rem))] gap-2"
			>
				<PopoverTitle>Why do we believe this?</PopoverTitle>
				<ProvenanceDetails sample={sample} />
			</PopoverContent>
		</PopoverRoot>
	);
}

function ReviewMemoryLink({ tediId }: { tediId: string }) {
	return (
		<Link
			render={<OsRouterLink to="/team/$tediId/memory" params={{ tediId }} />}
			className="min-h-11"
		>
			Review in this tedi&apos;s memory
		</Link>
	);
}

function SampleRow({ sample }: { sample: MemoryHealthFindingSample }) {
	return (
		<li
			data-slot="memory-health-sample"
			className="flex min-w-0 flex-col gap-1 py-2"
		>
			<Text role="body" tone="strong" className="m-0 line-clamp-2 break-words">
				{sample.text}
			</Text>
			<Text role="label" tone="secondary" className="m-0 break-words">
				{sample.detail}
			</Text>
			<span className="flex flex-wrap items-center gap-1">
				<WhyWeBelieveThis sample={sample} />
				{sample.tediId ? (
					<ReviewMemoryLink tediId={sample.tediId} />
				) : (
					<Text role="label" tone="secondary" className="m-0">
						Org-wide fact
					</Text>
				)}
			</span>
		</li>
	);
}

export function SampleGroup({
	samples,
}: {
	samples: MemoryHealthFindingSample[];
}) {
	if (samples.length === 1) return <SampleRow sample={samples[0]!} />;
	return (
		<li data-slot="memory-health-sample" className="grid min-w-0 gap-1 py-2">
			<Text role="body" tone="strong" className="m-0 break-words">
				{samples[0]!.text}
			</Text>
			<Collapsible>
				<CollapsibleDefaultTrigger className="min-h-11">
					{samples.length} sources
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
						{samples.map((sample) => (
							<li key={sample.factId} className="grid gap-1 py-2">
								<Text
									role="label"
									tone="secondary"
									className="m-0 wrap-anywhere"
								>
									Fact: {sample.factId}
								</Text>
								<Text className="m-0 break-words">{sample.detail}</Text>
								<ProvenanceDetails sample={sample} showText={false} />
								{sample.tediId && <ReviewMemoryLink tediId={sample.tediId} />}
							</li>
						))}
					</ul>
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}
