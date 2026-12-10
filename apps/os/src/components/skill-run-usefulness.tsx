import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { runUsefulnessQueryOptions } from "@/lib/os-query-options";
import { TONE_BADGE_VARIANTS } from "@/lib/status-tone";

export type RunUsefulness = Awaited<
	ReturnType<typeof osApi.skills.getRunUsefulness>
>;

const NOT_ASSESSED_REASON: Record<RunUsefulness["reason"], string> = {
	assessment:
		"The recorded observations were not enough to say whether the run helped.",
	unlinked:
		"This run is not linked to a Work Item, so there is no goal to check.",
	not_terminal: "The run has not finished yet.",
	no_accepted_outcome:
		"The linked Work Item has no accepted outcome to compare.",
	no_observation:
		"No one has recorded what this run changed yet, so there is nothing to judge.",
	evidence_overflow:
		"There are too many recorded observations to assess at once.",
	model_unavailable: "The assessment could not be made right now.",
};

const EVIDENCE_SOURCE_LABEL: Record<RunUsefulness["evidenceSource"], string> = {
	human_attestation: "Observed and recorded by a person",
	none: "No evidence",
};

const VERDICT: Record<
	"supports" | "contradicts",
	{ label: string; tone: keyof typeof TONE_BADGE_VARIANTS; text: string }
> = {
	supports: {
		label: "Supports the outcome",
		tone: "done",
		text: "The recorded observations match the Work Item's accepted outcome.",
	},
	contradicts: {
		label: "Contradicts the outcome",
		tone: "blocked",
		text: "The recorded observations do not match the Work Item's accepted outcome.",
	},
};

/**
 * The advisory verdict: do a person's recorded observations of the run's
 * effect fit the linked Work Item's accepted outcome. Nothing here proves the
 * run succeeded, and an unknown verdict is shown as "Not assessed".
 */
export function SkillRunUsefulnessView({
	usefulness,
}: {
	usefulness: RunUsefulness;
}) {
	const verdict =
		usefulness.reason === "assessment" && usefulness.alignment !== "unknown"
			? VERDICT[usefulness.alignment]
			: null;
	return (
		<div className="grid gap-2" data-usefulness={usefulness.alignment}>
			{verdict ? (
				<>
					<p className="m-0 flex flex-wrap items-center gap-2">
						<Badge variant={TONE_BADGE_VARIANTS[verdict.tone]}>
							{verdict.label}
						</Badge>
					</p>
					<Text as="p" className="m-0">
						{verdict.text}
					</Text>
					<Text as="p" role="label" tone="secondary" className="m-0">
						Evidence: {EVIDENCE_SOURCE_LABEL[usefulness.evidenceSource]}
					</Text>
					<ul
						aria-label="Observations cited"
						className="m-0 grid list-none gap-1 p-0"
					>
						{usefulness.observationIds.map((id) => (
							<li key={id}>
								<Text as="span" tone="mono-secondary">
									{id}
								</Text>
							</li>
						))}
					</ul>
				</>
			) : (
				<>
					<p className="m-0 flex flex-wrap items-center gap-2">
						<Badge variant={TONE_BADGE_VARIANTS.neutral}>Not assessed</Badge>
					</p>
					<Text as="p" tone="secondary" className="m-0">
						{NOT_ASSESSED_REASON[usefulness.reason]}
					</Text>
				</>
			)}
		</div>
	);
}

export function SkillRunUsefulnessSection({ runId }: { runId: string }) {
	const usefulness = useQuery({
		...runUsefulnessQueryOptions(runId),
		retry: false,
	});
	return (
		<PageSection aria-labelledby="skill-run-usefulness-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-run-usefulness-title">
						Was it useful?
					</SectionTitle>
					<SectionDescription>
						An advisory check of what people observed this run change against
						the Work Item's accepted outcome. It is not proof the run worked.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{usefulness.isPending ? (
				<Skeleton className="h-14" aria-label="Loading usefulness verdict" />
			) : usefulness.isError ? (
				<LoadError
					title="The usefulness verdict could not be loaded"
					error={usefulness.error}
					onRetry={() => usefulness.refetch()}
					retrying={usefulness.isFetching}
				/>
			) : (
				<SkillRunUsefulnessView usefulness={usefulness.data} />
			)}
		</PageSection>
	);
}
