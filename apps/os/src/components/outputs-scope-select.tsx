import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuEmpty,
	DropdownMenuFilterInput,
	DropdownMenuFilterProvider,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuList,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	type FileSort,
	fileTypeOfKind,
	KIND_FILTERS,
	type KindFilter,
	kindLabel,
} from "@/components/outputs-labels";
import type { OsOutputMaker } from "@tedix/api-contract/schemas/os-workspaces";
import {
	Archive,
	ArrowsDownUp,
	CaretDown,
	Files,
	ShareNetwork,
	SquaresFour,
	User,
} from "@phosphor-icons/react";

type SharingScope = "all" | "mine" | "organization";
export type ScopeFilter = SharingScope | OsOutputMaker;

const SCOPE_LABELS: Record<SharingScope, string> = {
	get all() {
		return germanCopy("Yours and shared", "Eigene und geteilte Dateien");
	},
	get mine() {
		return germanCopy("Created by you", "Von dir erstellt");
	},
	get organization() {
		return germanCopy("Shared in team", "Im Team geteilt");
	},
};

const MAKER_KIND = { user: "Person", tedi: "Tedi", external_agent: "Agent" };

const SORT_LABELS: Record<FileSort, string> = {
	get updated() {
		return germanCopy("Last changed", "Zuletzt geändert");
	},
	title: "Name",
};

function kindIcon(kind: KindFilter) {
	if (kind === "all") return Files;
	if (kind === "archived") return Archive;
	if (kind === "app") return SquaresFour;
	return fileTypeOfKind(kind).icon;
}

export function FileTypeSelect(props: {
	value: KindFilter;
	count: (kind: KindFilter) => string;
	onOpenChange: (open: boolean) => void;
	onChange: (kind: KindFilter) => void;
}) {
	const ActiveIcon = kindIcon(props.value);
	const label = kindLabel(props.value);
	return (
		<DropdownMenu onOpenChange={props.onOpenChange}>
			<DropdownMenuTrigger
				render={
					<Button
						variant="secondary"
						className="min-w-0 flex-1 sm:hidden"
						aria-label={germanCopy(
							`Filter by type: ${label}`,
							`Nach Typ filtern: ${label}`,
						)}
					/>
				}
			>
				<ActiveIcon aria-hidden size={16} />
				<span className="flex-1 truncate text-left">{label}</span>
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="min-w-52">
				{KIND_FILTERS.map((kind) => {
					const Icon = kindIcon(kind);
					return (
						<DropdownMenuItem
							key={kind}
							aria-current={kind === props.value}
							onClick={() => props.onChange(kind)}
						>
							<Icon aria-hidden size={16} />
							<span className="flex-1">{kindLabel(kind)}</span>
							<span className="tabular-nums text-kumo-subtle">
								{props.count(kind)}
							</span>
						</DropdownMenuItem>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function SortSelect(props: {
	value: FileSort;
	archived: boolean;
	onChange: (value: FileSort) => void;
}) {
	const labels = props.archived
		? { ...SORT_LABELS, updated: "Last archived" }
		: SORT_LABELS;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="secondary"
						className="shrink-0 justify-between"
						aria-label={`Sort by: ${labels[props.value]}`}
					/>
				}
			>
				<ArrowsDownUp aria-hidden size={14} />
				<span className="hidden sm:inline">{labels[props.value]}</span>
				<CaretDown aria-hidden size={12} className="hidden sm:inline" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{(["updated", "title"] as const).map((sort) => (
					<DropdownMenuItem key={sort} onClick={() => props.onChange(sort)}>
						{labels[sort]}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function ScopeSelect(props: {
	value: ScopeFilter;
	counts: Record<SharingScope, number>;
	makers: OsOutputMaker[];
	onChange: (value: ScopeFilter) => void;
}) {
	const { value, makers } = props;
	const maker = typeof value === "object" ? value : undefined;
	const label = typeof value === "string" ? SCOPE_LABELS[value] : value.name;
	const compactLabel =
		value === "all"
			? germanCopy("All files", "Alle Dateien")
			: value === "mine"
				? germanCopy("Yours", "Deine")
				: value === "organization"
					? germanCopy("Team", "Team")
					: label;
	return (
		<DropdownMenuFilterProvider>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="secondary"
							className="min-w-0 max-w-48 justify-between"
							aria-label={`Filter files: ${label}`}
						/>
					}
				>
					{maker || value === "mine" ? (
						<User aria-hidden size={14} />
					) : (
						<ShareNetwork aria-hidden size={14} />
					)}
					<span className="hidden truncate sm:inline">{label}</span>
					<span className="truncate sm:hidden">{compactLabel}</span>
					<CaretDown aria-hidden size={12} />
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="flex min-w-56 flex-col gap-1"
				>
					{makers.length > 0 && (
						<DropdownMenuFilterInput
							aria-label="Find a maker"
							placeholder="Find a maker…"
						/>
					)}
					<DropdownMenuList className="max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain">
						{(["all", "mine", "organization"] as const).map((scope) => (
							<DropdownMenuItem
								key={scope}
								onClick={() => props.onChange(scope)}
							>
								<span className="min-w-32 flex-1">{SCOPE_LABELS[scope]}</span>
								<span className="tabular-nums text-kumo-subtle">
									{props.counts[scope]}
								</span>
							</DropdownMenuItem>
						))}
						{makers.length > 0 && (
							<DropdownMenuGroup>
								<DropdownMenuSeparator />
								<DropdownMenuLabel>Created by</DropdownMenuLabel>
								{makers.map((maker) => (
									<DropdownMenuItem
										key={`${maker.kind}:${maker.id}`}
										label={maker.name}
										onClick={() => props.onChange(maker)}
									>
										<span className="flex-1">{maker.name}</span>
										<span className="text-kumo-inactive">
											{MAKER_KIND[maker.kind]}
										</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						)}
					</DropdownMenuList>
					<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
						No makers match
					</DropdownMenuEmpty>
				</DropdownMenuContent>
			</DropdownMenu>
		</DropdownMenuFilterProvider>
	);
}
