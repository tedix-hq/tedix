import { CaretDown } from "@phosphor-icons/react";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useId } from "react";
import { Button, ButtonGroup } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	EXIT_LABELS,
	type TriageExit,
	type TriageItem,
} from "@/components/triage-options";
import { workOwnerName } from "@/components/work-item-status";
import { TruncatedWorkLink } from "@/components/work-surface-primitives";
import {
	listRowProps,
	useListShortcuts,
} from "@/components/use-list-shortcuts";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { skillRunFailureAlert } from "@/lib/skill-run-failure-alert";
import { OS_COPY } from "@/shared/os-copy";

const PRIORITY_LABELS: Record<WorkItem["priority"], string> = {
	urgent: "Urgent",
	high: "High",
	normal: "Normal",
	low: "Low",
};

const SECONDARY_EXITS: readonly Exclude<TriageExit, "accept">[] = [
	"decline",
	"duplicate",
	"snooze",
];

export function TriageTable({
	items,
	projectNames,
	principalNames,
	onExit,
}: {
	items: readonly WorkItem[];
	projectNames: ReadonlyMap<string, string>;
	principalNames?: Map<string, string>;
	/** Absent for people who may not decide: the list is then read-only. */
	onExit?: (exit: TriageExit, item: TriageItem) => void;
}) {
	const { activeId, sheet } = useListShortcuts(items.map((item) => item.id));
	return (
		<>
			{sheet}
			<Table
				scrollLabel="Proposed work"
				mobileLayout="stacked"
				className="table-fixed sm:min-w-[44rem]"
			>
				<TableHeader>
					<TableRow>
						<TableHead scope="col" className={onExit ? "w-[32%]" : "w-[38%]"}>
							Title
						</TableHead>
						<TableHead scope="col" className={onExit ? "w-[16%]" : "w-[20%]"}>
							{OS_COPY.work.project}
						</TableHead>
						<TableHead scope="col" className={onExit ? "w-[14%]" : "w-[18%]"}>
							{OS_COPY.work.owner}
						</TableHead>
						<TableHead scope="col" className={onExit ? "w-[10%]" : "w-[11%]"}>
							Priority
						</TableHead>
						<TableHead scope="col" className={onExit ? "w-[12%]" : "w-[13%]"}>
							Proposed
						</TableHead>
						{onExit ? (
							<TableHead scope="col" sticky="right" className="w-[16%]">
								Decide
							</TableHead>
						) : null}
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((item) => {
						const title = plainWorkText(item.title);
						const failure = skillRunFailureAlert(item);
						const project = item.projectId
							? projectNames.get(item.projectId)
							: undefined;
						const owner = workOwnerName(
							item.accountableOwnerType,
							item.accountableOwnerId,
							principalNames,
						);
						return (
							<TableRow key={item.id} {...listRowProps(item.id, activeId)}>
								<TableCell className="py-2! whitespace-normal">
									<Link
										variant="record"
										href={`/work/items/${item.id}`}
										className="font-medium"
									>
										<span className="line-clamp-2">{title}</span>
									</Link>
									{failure && (
										<Text as="p" role="caption" tone="secondary">
											{failure.summary}
										</Text>
									)}
								</TableCell>
								<TableCell
									className="py-2! sm:truncate"
									label={OS_COPY.work.project}
								>
									{item.projectId ? (
										<TruncatedWorkLink
											href={`/work/projects/${item.projectId}`}
											className="sm:block sm:max-w-full sm:truncate"
										>
											{project ?? "Open project"}
										</TruncatedWorkLink>
									) : (
										<Text as="span" tone="secondary">
											No project
										</Text>
									)}
								</TableCell>
								<TableCell
									className="py-2! sm:truncate"
									label={OS_COPY.work.owner}
									title={owner}
								>
									{owner}
								</TableCell>
								<TableCell className="py-2!" label="Priority">
									{PRIORITY_LABELS[item.priority]}
								</TableCell>
								<TableCell className="py-2!" label="Proposed">
									<time dateTime={item.createdAt}>
										{workDate(item.createdAt)}
									</time>
								</TableCell>
								{onExit ? (
									<TableCell
										sticky="right"
										className="py-2! whitespace-normal"
										label="Decide"
									>
										<ButtonGroup aria-label={`Decide ${title}`}>
											<Button
												size="sm"
												variant="default"
												onClick={() => onExit("accept", item)}
											>
												{EXIT_LABELS.accept}
											</Button>
											<DropdownMenu>
												<DropdownMenuTrigger
													render={
														<Button
															size="sm"
															variant="outline"
															className="px-2"
															aria-label={`More decisions for ${title}`}
															icon={
																<CaretDown
																	aria-hidden="true"
																	className="size-3.5"
																/>
															}
														/>
													}
												/>
												<DropdownMenuContent align="end">
													{SECONDARY_EXITS.map((exit) => (
														<DropdownMenuItem
															key={exit}
															variant={
																exit === "decline" ? "destructive" : "default"
															}
															onClick={() => onExit(exit, item)}
														>
															{EXIT_LABELS[exit]}
														</DropdownMenuItem>
													))}
												</DropdownMenuContent>
											</DropdownMenu>
										</ButtonGroup>
									</TableCell>
								) : null}
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</>
	);
}

export function Field({
	label,
	children,
}: {
	label: string;
	children: (id: string) => React.ReactNode;
}) {
	const id = useId();
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{label}</Label>
			{children(id)}
		</div>
	);
}
