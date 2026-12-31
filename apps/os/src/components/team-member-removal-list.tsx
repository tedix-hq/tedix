import { useQuery } from "@tanstack/react-query";
import type {
	HandoverItem,
	MemberRemovalSummary,
} from "@tedix/api-contract/schemas/member-removal";
import { useRef, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Collection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { ListEmpty } from "@/components/list-state";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { MEMBERS_PAGE_SIZE } from "@/lib/query-options/admin";
import { absoluteTime } from "@/lib/time";

const itemLabels: Record<HandoverItem["kind"], string> = {
	task: "Task",
	taskStewardship: "Task stewardship",
	workspace: "Private workspace",
	file: "File",
	tedi: "Tedi",
	connection: "Connection",
	shareLink: "Share link",
	workspaceLink: "Workspace share link",
	repeatingTask: "Repeating task",
};

function HandoverItems({
	title,
	items,
	empty,
}: {
	title: string;
	items: HandoverItem[];
	empty: string;
}) {
	return (
		<section className="space-y-2">
			<Text as="h3" role="section">
				{title}
			</Text>
			{items.length === 0 ? (
				<Text role="body" tone="secondary">
					{empty}
				</Text>
			) : (
				<Collection appearance="inline" aria-label={title}>
					{items.map((item) => (
						<li
							key={`${item.kind}:${item.id}`}
							className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2"
						>
							<div className="min-w-0 break-words">
								<Text role="label" tone="secondary">
									{itemLabels[item.kind]}
								</Text>
								<Text role="body">{item.title}</Text>
							</div>
							<Text role="label" className="min-w-0 break-words">
								{item.newOwner ?? "Unowned"}
							</Text>
						</li>
					))}
				</Collection>
			)}
		</section>
	);
}

export function TeamMemberRemovalList({
	organizationId,
	records,
	page,
	total,
	onPageChange,
}: {
	organizationId: string;
	records: MemberRemovalSummary[];
	page: number;
	total: number;
	onPageChange: (page: number) => void;
}) {
	useOsFormattingPreferences();
	const [selected, setSelected] = useState<MemberRemovalSummary | null>(null);
	const [open, setOpen] = useState(false);
	const opener = useRef<HTMLButtonElement | null>(null);
	const detail = useQuery({
		...osQuery.members.getRemoval.queryOptions({
			input: { organizationId, removalId: selected?.id ?? "" },
		}),
		enabled: open && selected !== null,
	});
	const items = detail.data?.items;

	return (
		<>
			{records.length === 0 ? (
				<ListEmpty
					title="No removed members match"
					description="Removal records appear here when an admin removes a member."
				/>
			) : (
				<Collection appearance="inline" aria-label="Removed members">
					{records.map((record) => (
						<li
							key={record.id}
							className="flex flex-wrap items-start justify-between gap-3 py-3"
						>
							<div className="min-w-0 space-y-1 break-words">
								<div className="flex flex-wrap items-center gap-2">
									<Text as="h3" role="body" weight="medium">
										{record.name || record.email}
									</Text>
									<Badge variant="secondary">Removed</Badge>
								</div>
								{record.name && (
									<Text role="label" tone="secondary">
										{record.email}
									</Text>
								)}
								<Text role="label" tone="secondary">
									{absoluteTime(record.removedAt)} · Removed by{" "}
									{record.removedBy}
								</Text>
							</div>
							<Button
								size="sm"
								variant="outline"
								onClick={(event) => {
									opener.current = event.currentTarget;
									setSelected(record);
									setOpen(true);
								}}
							>
								View handover
							</Button>
						</li>
					))}
				</Collection>
			)}
			{total > 0 && (
				<Pagination
					className="mt-4 flex-col items-stretch gap-3 border-t pt-4 sm:flex-row sm:items-center"
					page={page}
					perPage={MEMBERS_PAGE_SIZE}
					totalCount={total}
					setPage={onPageChange}
				>
					<Pagination.Info />
					<Pagination.Controls controls="simple" />
				</Pagination>
			)}
			<Dialog
				open={open}
				onOpenChange={setOpen}
				onOpenChangeComplete={(next) => {
					if (!next) setSelected(null);
				}}
			>
				<DialogContent size="xl" finalFocus={opener}>
					<DialogHeader>
						<DialogTitle>
							Handover for {selected?.name || selected?.email}
						</DialogTitle>
						<DialogDescription>
							{selected &&
								`Removed on ${absoluteTime(selected.removedAt)} by ${selected.removedBy}. This record shows ownership at the time of removal.`}
						</DialogDescription>
					</DialogHeader>
					<DialogBody className="space-y-5">
						{detail.isError ? (
							<LoadError
								title="The handover record is unavailable"
								error={detail.error}
								onRetry={() => detail.refetch()}
								retrying={detail.isFetching}
							/>
						) : items === undefined ? (
							<Skeleton className="h-20 w-full" aria-label="Loading handover" />
						) : items === null ? (
							<Text role="body">
								This removal was recorded before item handovers were saved.
							</Text>
						) : (
							<>
								<HandoverItems
									title="Handed over"
									items={items.filter((item) => item.newOwner !== null)}
									empty="No items were handed over."
								/>
								<HandoverItems
									title="Still unowned after removal"
									items={items.filter((item) => item.newOwner === null)}
									empty="No items were left without an owner."
								/>
							</>
						)}
					</DialogBody>
				</DialogContent>
			</Dialog>
		</>
	);
}
