import { useQuery } from "@tanstack/react-query";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import type { OsOutputMaker } from "@tedix/api-contract/schemas/os-workspaces";
import { isAgentMemberKind } from "@tedix/api-contract/schemas/browser-agent-seat";
import { Button } from "@/components/kumo/button";
import { KumoSelect } from "@/components/kumo/select";
import { osQuery } from "@/lib/os-query-options";
import { membersListQueryOptions } from "@/lib/query-options/admin";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";
import { formatDateTime } from "@/lib/time";

export type PaletteDate = {
	value: string;
	label: string;
	from?: string;
	before?: string;
};

function dateChoices(now: Date): PaletteDate[] {
	const year = now.getFullYear();
	const month = now.getMonth();
	return [
		{ value: "any", label: "Any time" },
		{
			value: "last-year",
			label: "Last year",
			from: new Date(year - 1, 0, 1).toISOString(),
			before: new Date(year, 0, 1).toISOString(),
		},
		...Array.from({ length: 13 }, (_, index) => {
			const start = new Date(year, month - index, 1);
			const end = new Date(year, month - index + 1, 1);
			const label = formatDateTime(new Date(year, month - index, 15), {
				month: "long",
				year: "numeric",
			});
			return {
				value: start.toISOString(),
				label:
					index === 0
						? "This month"
						: index === 1
							? `Last month · ${label}`
							: label,
				from: start.toISOString(),
				before: end.toISOString(),
			};
		}),
		{
			value: "older",
			label: "Earlier",
			before: new Date(year, month - 12, 1).toISOString(),
		},
	];
}

function DateFilter({
	label,
	date,
	dates,
	onDate,
}: {
	label: string;
	date?: PaletteDate;
	dates: PaletteDate[];
	onDate: (date: PaletteDate | undefined) => void;
}) {
	return (
		<div className="grid min-w-0 gap-1">
			<span className="type-tedix-label text-kumo-subtle">{label}</span>
			<KumoSelect
				aria-label={label}
				value={date?.value ?? "any"}
				items={dates}
				onValueChange={(value) =>
					onDate(
						value === "any"
							? undefined
							: dates.find((item) => item.value === value),
					)
				}
			/>
		</div>
	);
}

const makerKey = (maker: Pick<OsOutputMaker, "kind" | "id">) =>
	`${maker.kind}:${maker.id}`;

export function OsCommandPaletteFilters({
	organizationId,
	maker,
	created,
	finished,
	onMaker,
	onCreated,
	onFinished,
	onClear,
}: {
	organizationId?: string;
	maker?: SearchCreation["maker"];
	created?: PaletteDate;
	finished?: PaletteDate;
	onMaker: (maker: SearchCreation["maker"]) => void;
	onCreated: (date: PaletteDate | undefined) => void;
	onFinished: (date: PaletteDate | undefined) => void;
	onClear: () => void;
}) {
	const files = useQuery(
		osQuery.osWorkspaces.outputs.library.queryOptions({
			input: { status: "active", limit: 1, includeMakers: true },
			staleTime: 30_000,
		}),
	);
	const members = useQuery({
		...membersListQueryOptions({
			organizationId: organizationId ?? "",
			status: "active",
			limit: 100,
		}),
		enabled: !!organizationId,
		staleTime: 30_000,
	});
	const tedis = useQuery({ ...tediNamesQueryOptions(), staleTime: 30_000 });
	const makers = new Map<string, OsOutputMaker>();
	const canonicalUserIds = new Map<string, string>();
	for (const member of members.data?.data ?? []) {
		const id = member.userId ?? member.descopeUserId;
		if (!id || isAgentMemberKind(member.kind) || member.tediId) continue;
		if (member.descopeUserId) canonicalUserIds.set(member.descopeUserId, id);
		makers.set(`user:${id}`, {
			kind: "user",
			id,
			name: member.name || member.email,
		});
	}
	for (const fileMaker of files.data?.makers ?? []) {
		const id =
			fileMaker.kind === "user"
				? (canonicalUserIds.get(fileMaker.id) ?? fileMaker.id)
				: fileMaker.id;
		const option = { ...fileMaker, id };
		makers.set(makerKey(option), option);
	}
	for (const tedi of tedis.data?.data ?? []) {
		makers.set(`tedi:${tedi.id}`, {
			kind: "tedi",
			id: tedi.id,
			name: tedi.displayName ?? tedi.name,
		});
	}
	const sorted = [...makers.values()].sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const dates = dateChoices(new Date());
	return (
		<div className="grid grid-cols-2 items-end gap-2 border-b border-kumo-line px-3 pb-3 sm:grid-cols-3">
			<div className="grid min-w-0 gap-1">
				<span className="type-tedix-label text-kumo-subtle">Made by</span>
				<KumoSelect
					aria-label="Made by"
					value={maker ? makerKey(maker) : "any"}
					items={[
						{ value: "any", label: "Anyone" },
						...sorted.map((option) => ({
							value: makerKey(option),
							label:
								option.name +
								(option.kind === "tedi"
									? " · Tedi"
									: option.kind === "external_agent"
										? " · Agent"
										: ""),
						})),
					]}
					onValueChange={(value) => {
						const option = value ? makers.get(value) : undefined;
						onMaker(option && { kind: option.kind, id: option.id });
					}}
				/>
			</div>
			<DateFilter
				label="Created"
				date={created}
				dates={dates}
				onDate={onCreated}
			/>
			<DateFilter
				label="Finished"
				date={finished}
				dates={dates}
				onDate={onFinished}
			/>
			<p className="col-span-full type-tedix-caption text-kumo-subtle">
				Created uses the file or task creation date, or when a chat answer was
				sent. Finished shows only completed tasks.
			</p>
			{(files.isError || members.isError || tedis.isError) && (
				<p
					className="col-span-full type-tedix-caption text-kumo-subtle"
					role="status"
				>
					Some makers could not be loaded.
				</p>
			)}
			{(maker || created || finished) && (
				<Button
					size="sm"
					variant="ghost"
					className="justify-self-start"
					onClick={onClear}
				>
					Clear filters
				</Button>
			)}
		</div>
	);
}
