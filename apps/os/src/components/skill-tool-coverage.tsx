import { useQuery } from "@tanstack/react-query";
import type { McpHealthToolInventory } from "@tedix/api-contract/schemas/mcp-health";
import { useState, type ReactNode } from "react";
import {
	liveToolLabel,
	signInFreeCatalogMcpAddress,
} from "@/components/app-live-tools";
import { Link } from "@/components/kumo/link";
import { KumoSelect } from "@/components/kumo/select";
import { Collection, PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { SkillChip } from "@/components/skill-chip";
import type { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import {
	appDetailQueryOptions,
	appListQueryOptions,
	appLiveToolHealthQueryOptions,
} from "@/lib/query-options/apps";
import { skillToolCoverageQueryOptions } from "@/lib/query-options/skills";

type SkillToolCoverageReport = Awaited<
	ReturnType<typeof osApi.skills.auditToolCoverage>
>;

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

type CoverageReport = SkillToolCoverageReport & { liveTools?: boolean };

const NO_STORED_TOOLS_WARNING = "The selected app has no active tools.";

/**
 * A sign-in-free app lists what it can do from a live check, not stored
 * tools. Count those, as its app page does, and match them to the tool
 * names skills give.
 */
export function withLiveTools(
	report: SkillToolCoverageReport,
	inventory: McpHealthToolInventory | undefined,
): CoverageReport {
	const tools = inventory?.tools ?? [];
	if (!tools.length) return report;
	const liveNames = new Set(tools.map((tool) => tool.name));
	const named = new Set(
		report.skillsWithUnresolvedToolMetadata.flatMap((skill) => skill.toolNames),
	);
	const linkedSkillIds = new Set(
		report.skillsWithUnresolvedToolMetadata
			.filter((skill) => skill.toolNames.some((name) => liveNames.has(name)))
			.map((skill) => skill.id),
	);
	const uncovered = tools.filter((tool) => !named.has(tool.name));
	return {
		...report,
		liveTools: true,
		toolCount: tools.length,
		coveredToolCount: tools.length - uncovered.length,
		uncoveredToolCount: uncovered.length,
		skillsWithoutToolCoverage: report.skillsWithoutToolCoverage.filter(
			(skill) => !linkedSkillIds.has(skill.id),
		),
		skillsWithUnresolvedToolMetadata: report.skillsWithUnresolvedToolMetadata
			.map((skill) => ({
				...skill,
				toolNames: skill.toolNames.filter((name) => !liveNames.has(name)),
			}))
			.filter((skill) => skill.toolNames.length > 0),
		toolsWithoutSkillCoverage: uncovered.map((tool) => ({
			id: tool.name,
			toolId: tool.name,
			title: liveToolLabel(tool),
			readOnly: tool.readOnly,
			hasOutputSchema: true,
		})),
		readOnlyToolsMissingOutputSchema: [],
		warnings: [
			...report.warnings.filter(
				(warning) => !warning.startsWith(NO_STORED_TOOLS_WARNING),
			),
			...(inventory?.truncated
				? [
						"This app offers more than Tedix lists at once, so it may do more than counted here.",
					]
				: []),
		],
	};
}

function things(count: number) {
	return `${formatCount(count)} ${count === 1 ? "thing" : "things"}`;
}

/**
 * Read-only check for owners and admins: which of an app's actions skills
 * use, which skills name no action or an unknown one, and which look-ups
 * don't describe what they return.
 */
export function SkillToolCoverage() {
	useOsFormattingPreferences();
	const apps = useQuery({ ...appListQueryOptions(100), staleTime: 60_000 });
	const appRows = apps.data?.data ?? [];
	const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
	const app = appRows.find((row) => row.id === selectedAppId) ?? appRows[0];
	const appId = app?.id;
	const report = useQuery({
		...skillToolCoverageQueryOptions(appId),
		enabled: apps.isSuccess,
		staleTime: 60_000,
	});
	const detail = useQuery({
		...appDetailQueryOptions(appId ?? ""),
		enabled: Boolean(appId),
	});
	const liveSlug =
		app &&
		detail.data &&
		signInFreeCatalogMcpAddress(detail.data) &&
		report.data?.toolCount === 0 &&
		report.data.excludedToolCount === 0
			? app.slug
			: undefined;
	const live = useQuery({
		...appLiveToolHealthQueryOptions(liveSlug ?? ""),
		enabled: Boolean(liveSlug),
	});
	const data: CoverageReport | undefined =
		report.data && liveSlug
			? withLiveTools(report.data, live.data?.inventory)
			: report.data;
	const appName = app?.name ?? "this app";

	return (
		<PageSection>
			<div className="flex flex-wrap items-center gap-3">
				<Text
					as="p"
					role="body"
					tone="secondary"
					className="m-0 min-w-0 flex-1"
				>
					Shows which things an app can do are used by your skills, and which
					skills need a closer look. Nothing here changes a skill or an app.
				</Text>
				{appRows.length > 0 ? (
					<KumoSelect
						aria-label="App to check"
						className="max-w-64"
						value={appId ?? null}
						renderValue={(value) =>
							appRows.find((row) => row.id === value)?.name ?? "Choose an app"
						}
						onValueChange={(value) => {
							if (value) setSelectedAppId(value);
						}}
					>
						{appRows.map((row) => (
							<KumoSelect.Option key={row.id} value={row.id}>
								{row.name}
							</KumoSelect.Option>
						))}
					</KumoSelect>
				) : null}
			</div>
			<ListState
				query={
					!apps.isSuccess
						? apps
						: appId && detail.isPending
							? detail
							: liveSlug && live.isPending
								? live
								: report
				}
				label="this check"
				isEmpty={!data}
				empty={
					<ListEmpty
						title="Nothing to show"
						description="Choose an app to see which of its actions your skills use."
					/>
				}
			>
				{data ? (
					<>
						<Text as="p" role="body" className="m-0" aria-live="polite">
							{!appId
								? "No app chosen, so only skills are checked"
								: data.toolCount === 0
									? `Tedix doesn't know of anything ${appName} can do`
									: `Your skills use ${formatCount(data.coveredToolCount)} of the ${things(data.toolCount)} ${appName} can do`}
							{" · "}
							{data.skillCount === 0
								? "You have no skills yet"
								: `${formatCount(data.skillCount)} ${data.skillCount === 1 ? "skill" : "skills"} checked`}
							{data.excludedToolCount > 0
								? ` · ${things(data.excludedToolCount)} left out on purpose`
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
							title="Skills that name no app action"
							description="These skills don't say which app actions they use, so they can't be matched to an app."
							rows={data.skillsWithoutToolCoverage.map((skill) => ({
								key: skill.id,
								title: skill.title,
								href: `/skills/${skill.id}`,
								chips: skill.hasWorkflow ? undefined : ["No script"],
							}))}
						/>
						<GapSection
							id="coverage-unresolved-metadata"
							title="Skills naming actions the app doesn't have"
							description="These skills name actions the chosen app doesn't offer."
							rows={data.skillsWithUnresolvedToolMetadata.map((skill) => ({
								key: skill.id,
								title: skill.title,
								detail: skill.toolNames
									.map((name) => liveToolLabel({ name }))
									.join(", "),
								href: `/skills/${skill.id}`,
							}))}
						/>
						<GapSection
							id="coverage-tools-without-skills"
							title="Actions no skill uses"
							description="No skill names these actions yet."
							rows={data.toolsWithoutSkillCoverage.map((tool) => ({
								key: tool.id,
								title: liveToolLabel({ name: tool.toolId, title: tool.title }),
								detail: tool.readOnly ? "Only looks things up" : undefined,
								chips: tool.hasOutputSchema
									? undefined
									: ["Doesn't say what it returns"],
							}))}
						/>
						{data.liveTools ? null : (
							<GapSection
								id="coverage-missing-output-schema"
								title="Look-ups that don't say what they return"
								description="Without this, it's harder to know what a look-up gives back."
								rows={data.readOnlyToolsMissingOutputSchema.map((tool) => ({
									key: tool.id,
									title: liveToolLabel({
										name: tool.toolId,
										title: tool.title,
									}),
									chips: ["Doesn't say what it returns"],
								}))}
							/>
						)}
					</>
				) : null}
			</ListState>
		</PageSection>
	);
}
