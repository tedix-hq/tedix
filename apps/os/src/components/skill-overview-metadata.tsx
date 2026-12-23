import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink } from "@tanstack/react-router";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { SkillConnectionsList } from "@/components/skill-connections-list";
import { formatCount } from "@/lib/format";
import { installedAppEligibilityQueryOptions } from "@/lib/query-options/apps";
import { deriveSkillDocumentUse } from "@/lib/skill-documents";

export function SkillUsesSection({ skill }: { skill: SkillEntry }) {
	const installed = useQuery(installedAppEligibilityQueryOptions());
	const documents = deriveSkillDocumentUse(skill);
	return (
		<PageSection aria-labelledby="skill-uses-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-uses-title">
						What it uses and produces
					</SectionTitle>
					<SectionDescription>
						The apps it calls, and the documents and sheets it reads and writes.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SkillConnectionsList skill={skill} installed={installed} />
			{documents.length > 0 ? (
				<ul
					aria-label="Documents and sheets"
					className="m-0 flex list-none flex-wrap items-center gap-2 p-0"
				>
					{documents.map((use) => (
						<li key={`${use.kind}-${use.access}`}>
							<Badge variant="secondary">
								{use.access === "reads" ? "Reads" : "Writes"}{" "}
								{use.kind === "sheet" ? "sheets" : "documents"}
							</Badge>
						</li>
					))}
					<li>
						<Button
							variant="ghost"
							size="sm"
							render={<RouterLink to="/outputs" />}
						>
							Open documents
						</Button>
					</li>
				</ul>
			) : (
				<Text role="body" tone="secondary" className="m-0">
					No documents or sheets are named in this skill.
				</Text>
			)}
		</PageSection>
	);
}

export function SkillFeedbackSection({
	successCount,
	failureCount,
}: {
	successCount: number;
	failureCount: number;
}) {
	return (
		<PageSection aria-labelledby="skill-feedback-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-feedback-title">Feedback</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<Text role="body" className="m-0">
				{successCount + failureCount > 0
					? `${formatCount(successCount)} found it helpful · ${formatCount(failureCount)} found it unhelpful`
					: "No feedback yet."}
			</Text>
		</PageSection>
	);
}
