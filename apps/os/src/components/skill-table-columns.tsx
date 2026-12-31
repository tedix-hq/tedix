import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { TableColumn } from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Text } from "@/components/kumo/text";
import { SkillChip } from "@/components/skill-chip";
import {
	lifecycleTone,
	skillCatalogTitle,
	skillDetailLabel,
	skillOwnerLabel,
} from "@/components/skills-page-labels";
import { sentenceCase } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import type { SkillListHandlers } from "./skill-table";

function skillExecutable(
	skill: SkillEntry,
	handlers: SkillListHandlers,
): boolean | undefined {
	return handlers.executableResolved
		? handlers.executableIds.has(skill.id)
		: undefined;
}

function skillKindLabel(executable: boolean | undefined): string | null {
	if (executable === undefined) return null;
	return executable ? "Script" : "Instructions";
}

function SkillLastUsed({ skill }: { skill: SkillEntry }) {
	if (!skill.lastUsedAt) return <>Never</>;
	return (
		<time dateTime={skill.lastUsedAt} title={absoluteTime(skill.lastUsedAt)}>
			{relativeTime(skill.lastUsedAt)}
		</time>
	);
}

export function SkillStatusChip({ skill }: { skill: SkillEntry }) {
	if (!skill.lifecycleState)
		return <SkillChip tone="neutral">Unclassified</SkillChip>;
	return (
		<SkillChip tone={lifecycleTone(skill.lifecycleState)}>
			{sentenceCase(skill.lifecycleState)}
		</SkillChip>
	);
}

export function SkillRowActions({
	skill,
	handlers,
}: {
	skill: SkillEntry;
	handlers: SkillListHandlers;
}) {
	const params = { skillId: skill.id };
	const archived = skill.lifecycleState === "archived";
	const canArchive = !archived && handlers.onArchive;
	const canRestore = archived && handlers.onRestore;
	return (
		<>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/skills/$skillId" params={params} />}
			>
				Open
			</DropdownMenuLinkItem>
			{skillExecutable(skill, handlers) && handlers.canRun && !archived ? (
				<DropdownMenuLinkItem
					render={
						<OsRouterLink
							to="/skills/$skillId"
							params={params}
							search={{ run: true }}
						/>
					}
				>
					Run
				</DropdownMenuLinkItem>
			) : null}
			{handlers.onCopy ? (
				<DropdownMenuItem onClick={() => handlers.onCopy?.(skill)}>
					Copy
				</DropdownMenuItem>
			) : null}
			{canArchive || canRestore ? <DropdownMenuSeparator /> : null}
			{canArchive ? (
				<DropdownMenuItem
					variant="destructive"
					onClick={() => handlers.onArchive?.(skill)}
				>
					Archive
				</DropdownMenuItem>
			) : null}
			{canRestore ? (
				<DropdownMenuItem
					disabled={handlers.restoringId === skill.id}
					onClick={() => handlers.onRestore?.(skill)}
				>
					{handlers.restoringId === skill.id ? "Restoring…" : "Restore"}
				</DropdownMenuItem>
			) : null}
		</>
	);
}

export function skillColumns(
	handlers: SkillListHandlers,
	showStatus: boolean,
): TableColumn<SkillEntry>[] {
	const statusColumns: TableColumn<SkillEntry>[] = showStatus
		? [
				{
					header: "Status",
					width: "8rem",
					accessor: (skill) => <SkillStatusChip skill={skill} />,
				},
			]
		: [];
	return [
		{
			header: "Name",
			cellClassName: "whitespace-normal",
			accessor: (skill) => {
				const blurb = skill.summary ?? skill.description;
				return (
					<span className="grid min-w-0 gap-0.5">
						<Link
							variant="record"
							href={`/skills/${skill.id}`}
							title={skillDetailLabel(skill)}
							className="min-w-0 max-w-full"
						>
							<span className="truncate">
								{skillCatalogTitle(skill.title, handlers.catalogView)}
							</span>
						</Link>
						{blurb ? (
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="line-clamp-1 max-w-md break-words"
								title={blurb}
							>
								{blurb}
							</Text>
						) : null}
					</span>
				);
			},
		},
		...statusColumns,
		{
			header: "Details",
			width: "12rem",
			cellClassName: "whitespace-normal text-kumo-subtle",
			accessor: (skill) => (
				<SkillListDetails skill={skill} handlers={handlers} />
			),
		},
		{
			header: "Last used",
			width: "8.5rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) => <SkillLastUsed skill={skill} />,
		},
	];
}

export function SkillListDetails({
	skill,
	handlers,
}: {
	skill: SkillEntry;
	handlers: SkillListHandlers;
}) {
	const kind = skillKindLabel(skillExecutable(skill, handlers));
	return (
		<>
			{kind ? `${kind} · ` : null}
			{skillOwnerLabel(skill, handlers.tediNames)}
			{skill.declaresReadOnly ? (
				<span className="block">Skill declares no changes</span>
			) : null}
		</>
	);
}
