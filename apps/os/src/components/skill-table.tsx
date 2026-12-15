import { FolderOpen } from "@phosphor-icons/react";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { BookOpenText } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { ArchiveSelectedSkills } from "@/components/archive-selected-skills";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import { SkillChip } from "@/components/skill-chip";
import {
	evidenceLabel,
	folderLabel,
	groupSkillsByFolder,
	lifecycleTone,
	skillCatalogTitle,
	skillDetailLabel,
	skillOwnerLabel,
	skillSuccessRate,
} from "@/components/skills-page-labels";
import {
	formatCount,
	formatPercent,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import type { SkillsSearch } from "@/lib/skills-search";

export type SkillListHandlers = {
	executableIds: ReadonlySet<string>;
	/** False until the automation catalog loads; kinds stay blank until then. */
	executableResolved: boolean;
	tediNames: Record<string, string>;
	catalogView: SkillsSearch["catalogView"];
	canRun: boolean;
	/** Offered to people who may create skills. */
	onCopy?: (skill: SkillEntry) => void;
	/** Offered to owners and admins. */
	onArchive?: (skill: SkillEntry) => void;
	onRestore?: (skill: SkillEntry) => void;
	restoringId: string | null;
};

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

function SkillSuccessRate({ skill }: { skill: SkillEntry }) {
	const rate = skillSuccessRate(skill);
	if (rate === null)
		return (
			<Text as="span" role="label" tone="secondary">
				No runs yet
			</Text>
		);
	return (
		<span
			className="flex min-w-0 items-center gap-2"
			title={evidenceLabel(skill)}
		>
			<Meter
				label={`Success rate of ${skill.title}`}
				hideLabel
				value={Math.round(rate * 100)}
				className="w-16 shrink-0"
			/>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatPercent(rate)}
			</Text>
		</span>
	);
}

function SkillLastUsed({ skill }: { skill: SkillEntry }) {
	if (!skill.lastUsedAt) return <>Never</>;
	return (
		<time dateTime={skill.lastUsedAt} title={absoluteTime(skill.lastUsedAt)}>
			{relativeTime(skill.lastUsedAt)}
		</time>
	);
}

function SkillStatusChip({ skill }: { skill: SkillEntry }) {
	if (!skill.lifecycleState) return null;
	return (
		<SkillChip tone={lifecycleTone(skill.lifecycleState)}>
			{sentenceCase(skill.lifecycleState)}
		</SkillChip>
	);
}

function SkillRowActions({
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

function skillColumns(handlers: SkillListHandlers): TableColumn<SkillEntry>[] {
	return [
		{
			header: "Name",
			cellClassName: "whitespace-normal",
			accessor: (skill) => {
				const blurb = skill.summary ?? skill.description;
				return (
					<span className="grid min-w-0 gap-0.5">
						<Link
							href={`/skills/${skill.id}`}
							title={skillDetailLabel(skill)}
							className="min-w-0 truncate font-medium text-kumo-strong"
						>
							{skillCatalogTitle(skill.title, handlers.catalogView)}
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
		{
			header: "Kind",
			width: "8rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) =>
				skillKindLabel(skillExecutable(skill, handlers)) ?? "",
		},
		{
			header: "Owner",
			width: "10rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) => skillOwnerLabel(skill, handlers.tediNames),
		},
		{
			header: "Success rate",
			width: "9.5rem",
			accessor: (skill) => <SkillSuccessRate skill={skill} />,
		},
		{
			header: "Last used",
			width: "8.5rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) => <SkillLastUsed skill={skill} />,
		},
		{
			header: "Status",
			width: "8rem",
			accessor: (skill) => <SkillStatusChip skill={skill} />,
		},
	];
}

/** One skill on phones: the same name, facts, status and '⋯' menu as the table. */
function SkillCollectionRow({
	skill,
	selectRow,
	handlers,
}: {
	skill: SkillEntry;
	selectRow: ReactNode;
	handlers: SkillListHandlers;
}) {
	useOsFormattingPreferences();
	const kind = skillKindLabel(skillExecutable(skill, handlers));
	const rate = skillSuccessRate(skill);
	return (
		<li className="flex min-w-0 items-center">
			{selectRow ? (
				<span className="flex shrink-0 ps-3">{selectRow}</span>
			) : null}
			<Link
				variant="collection"
				href={`/skills/${skill.id}`}
				title={skillDetailLabel(skill)}
				className="flex min-h-16 w-full min-w-0 flex-1 items-start gap-3! py-3 ps-4 pe-2"
			>
				<span className="grid min-w-0 flex-1 gap-1">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="min-w-0 truncate"
						>
							{skillCatalogTitle(skill.title, handlers.catalogView)}
						</Text>
						<SkillStatusChip skill={skill} />
					</span>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="wrap-anywhere"
						data-row-summary
					>
						{kind ? `${kind} · ` : null}
						{skillOwnerLabel(skill, handlers.tediNames)} ·{" "}
						{rate === null ? "no runs yet" : `${formatPercent(rate)} succeeded`}
						{" · last used "}
						<SkillLastUsed skill={skill} />
					</Text>
				</span>
			</Link>
			<span className="shrink-0 pe-2">
				<RowActionsMenu label={`Actions for ${skill.title}`}>
					<SkillRowActions skill={skill} handlers={handlers} />
				</RowActionsMenu>
			</span>
		</li>
	);
}

export function SkillsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<BookOpenText size={20} />
				</EmptyMedia>
				<EmptyTitle>No skills yet</EmptyTitle>
				<EmptyDescription>
					Skills are recorded by tedis as they learn, or authored through the
					Skill Workshop — both appear here.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

export function SkillTable({
	entries,
	handlers,
	selectable,
	label,
}: {
	entries: SkillEntry[];
	handlers: SkillListHandlers;
	/** Owners and admins can tick rows to archive them together. */
	selectable: boolean;
	label: string;
}) {
	return (
		<DataTable
			data={entries}
			columns={skillColumns(handlers)}
			rowKey={(skill) => skill.id}
			scrollLabel={label}
			rowActions={(skill) => (
				<SkillRowActions skill={skill} handlers={handlers} />
			)}
			rowActionsLabel={(skill) => `Actions for ${skill.title}`}
			selection={
				selectable
					? {
							getRowId: (skill) => skill.id,
							rowLabel: (skill) => skill.title,
							actions: (rows) => (
								<ArchiveSelectedSkills
									selected={
										new Map(
											rows
												.filter((skill) => skill.lifecycleState !== "archived")
												.map((skill) => [skill.id, skill.title]),
										)
									}
									onDone={() => undefined}
								/>
							),
						}
					: undefined
			}
			collectionItem={(skill, _index, selectRow) => (
				<SkillCollectionRow
					skill={skill}
					selectRow={selectRow}
					handlers={handlers}
				/>
			)}
			collectionLabel={label}
		/>
	);
}

export function SkillFolderGroups({
	entries,
	handlers,
	selectable,
}: {
	entries: readonly SkillEntry[];
	handlers: SkillListHandlers;
	selectable: boolean;
}) {
	const groups = useMemo(() => groupSkillsByFolder(entries), [entries]);
	return (
		<div className="grid min-w-0 gap-tedix-section">
			{groups.map((group) => {
				const label = folderLabel(group.path);
				return (
					<section
						key={group.path ?? ""}
						aria-label={label}
						data-folder-path={group.path ?? undefined}
						className="grid min-w-0 gap-2"
					>
						<Text
							as="h2"
							role="label"
							weight="medium"
							className="flex items-center gap-2"
						>
							<FolderOpen size={16} aria-hidden className="shrink-0" />
							<span className="min-w-0 wrap-anywhere">{label}</span>
							<span className="text-kumo-subtle tabular-nums">
								{formatCount(group.skills.length)}
							</span>
						</Text>
						<SkillTable
							entries={group.skills}
							handlers={handlers}
							selectable={selectable}
							label={`Skills in ${label}`}
						/>
					</section>
				);
			})}
		</div>
	);
}
