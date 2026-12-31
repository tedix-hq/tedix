import { BookOpenText, FolderOpen } from "@phosphor-icons/react";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useMemo, type ReactNode } from "react";
import { ArchiveSelectedSkills } from "@/components/archive-selected-skills";
import { DataTable } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	folderLabel,
	groupSkillsByFolder,
	skillCatalogTitle,
	skillDetailLabel,
} from "@/components/skills-page-labels";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import type { SkillsSearch } from "@/lib/skills-search";
import {
	skillColumns,
	SkillListDetails,
	SkillRowActions,
	SkillStatusChip,
} from "./skill-table-columns";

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

/** One skill on phones with the same facts and actions as the table. */
function SkillCollectionRow({
	skill,
	selectRow,
	handlers,
	showStatus,
}: {
	skill: SkillEntry;
	selectRow: ReactNode;
	handlers: SkillListHandlers;
	showStatus: boolean;
}) {
	useOsFormattingPreferences();
	const blurb = skill.summary ?? skill.description;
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
						<Text as="span" role="body" className="min-w-0 truncate">
							{skillCatalogTitle(skill.title, handlers.catalogView)}
						</Text>
						{showStatus && <SkillStatusChip skill={skill} />}
					</span>
					{blurb ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="line-clamp-2 break-words"
						>
							{blurb}
						</Text>
					) : null}
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="wrap-anywhere"
						data-row-summary
					>
						<SkillListDetails skill={skill} handlers={handlers} />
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

export function SkillsEmpty({ canCreate }: { canCreate: boolean }) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<BookOpenText size={20} />
				</EmptyMedia>
				<EmptyTitle>No skills yet</EmptyTitle>
				<EmptyDescription>
					{canCreate
						? "In Chat, describe the task you want a tedi to repeat."
						: "Saved skills will appear here."}
				</EmptyDescription>
			</EmptyHeader>
			{canCreate ? (
				<EmptyContent>
					<Button variant="outline" render={<Link href="/chat" />}>
						Open Chat
					</Button>
				</EmptyContent>
			) : null}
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
	const showStatus =
		entries.length < 2 ||
		entries.some((skill) => skill.lifecycleState !== "proven");
	return (
		<DataTable
			data={entries}
			columns={skillColumns(handlers, showStatus)}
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
					showStatus={showStatus}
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
