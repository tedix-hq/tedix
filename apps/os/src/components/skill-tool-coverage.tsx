import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "@/components/kumo/link";
import { KumoSelect } from "@/components/kumo/select";
import { Collection, PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { SkillChip } from "@/components/skill-chip";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { appListQueryOptions } from "@/lib/query-options/apps";
import { skillToolCoverageQueryOptions } from "@/lib/query-options/skills";

type CoverageRow = {
	key: string;
	title: string;
	detail?: string;
	href?: string;
	chips?: readonly string[];
};

function GapSection({
	id,
	title,
	description,
	rows,
}: {
	id: string;
	title: string;
	description: string;
	rows: readonly CoverageRow[];
}) {
	useOsFormattingPreferences();
	return (
		<section aria-labelledby={id} className="grid gap-2">
			<Text as="h2" role="section" id={id}>
				{title} ({formatCount(rows.length)})
			</Text>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{description}
			</Text>
			{rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary" className="m-0">
					No gaps found.
				</Text>
			) : (
				<Collection>
					{rows.map((row) => {
						const body: ReactNode = (
							<span className="grid min-w-0 flex-1 gap-1">
								<span className="flex min-w-0 flex-wrap items-center gap-2">
									<Text
										as="strong"
										role="body"
										weight="medium"
										className="min-w-0 truncate"
									>
										{row.title}
									</Text>
									{row.chips?.map((chip) => (
										<SkillChip key={chip} tone="warn">
											{chip}
										</SkillChip>
									))}
								</span>
								{row.detail ? (
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="max-sm:wrap-anywhere"
									>
										{row.detail}
									</Text>
								) : null}
							</span>
						);
						return (
							<li key={row.key} className="min-w-0">
								{row.href ? (
									<Link
										variant="collection"
										href={row.href}
										className="flex min-h-14 w-full min-w-0 items-start gap-3! px-4 py-3"
									>
										{body}
									</Link>
								) : (
									<div className="flex min-h-14 min-w-0 items-start gap-3 px-4 py-3">
										{body}
									</div>
								)}
							</li>
						);
					})}
				</Collection>
			)}
		</section>
	);
}

/**
 * Read-only report for owners and admins: which skills name no tool, which
 * app tools no skill uses, and which read-only tools have no output schema.
 */
export function SkillToolCoverage() {
	useOsFormattingPreferences();
	const apps = useQuery({ ...appListQueryOptions(100), staleTime: 60_000 });
	const appRows = apps.data?.data ?? [];
	const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
	const appId =
		appRows.find((app) => app.id === selectedAppId)?.id ?? appRows[0]?.id;
	const report = useQuery({
		...skillToolCoverageQueryOptions(appId),
		enabled: apps.isSuccess,
		staleTime: 60_000,
	});
	const data = report.data;
	const appName = appRows.find((app) => app.id === appId)?.name;

	return (
		<PageSection>
			<div className="flex flex-wrap items-center gap-3">
				<Text
					as="p"
					role="body"
					tone="secondary"
					className="m-0 min-w-0 flex-1"
				>
					Shows where skills and the tools they use are missing links or
					metadata. Nothing here changes any skill or tool.
				</Text>
				{appRows.length > 0 ? (
					<KumoSelect
						aria-label="App to check"
						className="max-w-64"
						value={appId ?? null}
						renderValue={(value) =>
							appRows.find((app) => app.id === value)?.name ?? "Choose an app"
						}
						onValueChange={(value) => {
							if (value) setSelectedAppId(value);
						}}
					>
						{appRows.map((app) => (
							<KumoSelect.Option key={app.id} value={app.id}>
								{app.name}
							</KumoSelect.Option>
						))}
					</KumoSelect>
				) : null}
			</div>
			<ListState
				query={apps.isSuccess ? report : apps}
				label="tool coverage"
				isEmpty={!data}
				empty={
					<ListEmpty
						title="No coverage report"
						description="Pick an app to check its tools."
					/>
				}
			>
				{data ? (
					<>
						<Text as="p" role="body" className="m-0" aria-live="polite">
							{appId
								? `${formatCount(data.coveredToolCount)} of ${formatCount(
										data.toolCount,
									)} ${appName ?? "app"} tools are used by a skill`
								: "No app selected, so only skills are checked"}
							{" · "}
							{formatCount(data.skillCount)}{" "}
							{data.skillCount === 1 ? "skill" : "skills"} checked
							{data.excludedToolCount > 0
								? ` · ${formatCount(data.excludedToolCount)} tools left out on purpose`
								: ""}
						</Text>
						{data.warnings.map((warning) => (
							<Text
								key={warning}
								as="p"
								role="body"
								tone="secondary"
								className="m-0"
							>
								{warning}
							</Text>
						))}
						<GapSection
							id="coverage-skills-without-tools"
							title="Skills with no tools"
							description="These skills list no tool, so nothing links them to what they use."
							rows={data.skillsWithoutToolCoverage.map((skill) => ({
								key: skill.id,
								title: skill.title,
								detail: skill.slug ?? undefined,
								href: `/skills/${skill.id}`,
								chips: skill.hasWorkflow ? undefined : ["No script"],
							}))}
						/>
						<GapSection
							id="coverage-unresolved-metadata"
							title="Skills naming unknown tools"
							description="These skills name tools that don't exist in the selected app."
							rows={data.skillsWithUnresolvedToolMetadata.map((skill) => ({
								key: skill.id,
								title: skill.title,
								detail: skill.toolNames.join(", "),
								href: `/skills/${skill.id}`,
							}))}
						/>
						<GapSection
							id="coverage-tools-without-skills"
							title="Tools no skill uses"
							description="No skill lists these tools."
							rows={data.toolsWithoutSkillCoverage.map((tool) => ({
								key: tool.id,
								title: tool.title,
								detail: tool.readOnly
									? `${tool.toolId} · read-only`
									: tool.toolId,
								chips: tool.hasOutputSchema
									? undefined
									: ["Doesn't describe what it returns"],
							}))}
						/>
						<GapSection
							id="coverage-missing-output-schema"
							title="Read-only tools that don't describe what they return"
							description="Without this description, it's harder to know what to expect from a tool."
							rows={data.readOnlyToolsMissingOutputSchema.map((tool) => ({
								key: tool.id,
								title: tool.title,
								detail: tool.toolId,
								chips: ["Doesn't describe what it returns"],
							}))}
						/>
					</>
				) : null}
			</ListState>
		</PageSection>
	);
}
