import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { MemoryEntitySchema } from "@tedix/api-contract/contracts/memory-entities";
import type { z } from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { SectionTitle } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { MemoryEntityMergeReview } from "@/components/memory-entity-merge-review";
import {
	memoryEntityListQueryOptions,
	type MemoryEntityFilters,
} from "@/lib/query-options/memory";

type MemoryEntity = z.infer<typeof MemoryEntitySchema>;

const ALL = "all";

const TYPE_LABELS: Record<MemoryEntity["entityType"], string> = {
	person: "Person",
	organization: "Organization",
	product: "Product",
	service: "Service",
	tool: "Tool",
	api: "API",
	repository: "Repository",
	document: "Document",
	domain: "Domain",
	location: "Location",
	event: "Event",
	concept: "Concept",
	other: "Other",
};

const STATUS_LABELS: Record<MemoryEntity["status"], string> = {
	active: "Active",
	merged: "Merged",
	deprecated: "Deprecated",
};

function labelChoices(labels: Record<string, string>) {
	return Object.entries(labels).map(([value, label]) => ({ value, label }));
}

const TYPE_CHOICES = [
	{ value: ALL, label: "All types" },
	...labelChoices(TYPE_LABELS),
];

const STATUS_CHOICES = [
	{ value: ALL, label: "Any status" },
	...labelChoices(STATUS_LABELS),
];

function FilterSelect({
	label,
	value,
	choices,
	onChange,
}: {
	label: string;
	value: string;
	choices: readonly { value: string; label: string }[];
	onChange: (value: string) => void;
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				if (next !== null) onChange(next);
			}}
		>
			<SelectTrigger aria-label={label} className="w-full min-w-0 sm:w-48">
				<SelectValue>
					{choices.find((choice) => choice.value === value)?.label}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{choices.map((choice) => (
					<SelectItem key={choice.value} value={choice.value}>
						{choice.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

/** The organization's governed memory entities, filtered by type and status. */
export function MemoryEntityList() {
	const [type, setType] = useState(ALL);
	const [status, setStatus] = useState(ALL);
	const [selected, setSelected] = useState<string>();
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const filters = {
		...(type === ALL ? {} : { entityType: type }),
		...(status === ALL ? {} : { status }),
	} as MemoryEntityFilters;
	const hasFilters = type !== ALL || status !== ALL;
	const entities = useInfiniteQuery(memoryEntityListQueryOptions(filters));
	const rows = entities.data?.pages.flatMap((page) => page.entities) ?? [];
	return (
		<section aria-label="Governed entities" className="grid gap-3">
			<SectionTitle>Entities</SectionTitle>
			<div className="grid gap-2 sm:flex">
				<FilterSelect
					label="Entity type"
					value={type}
					choices={TYPE_CHOICES}
					onChange={setType}
				/>
				<FilterSelect
					label="Entity status"
					value={status}
					choices={STATUS_CHOICES}
					onChange={setStatus}
				/>
			</div>
			{entities.isPending ? (
				<div role="status" aria-label="Loading entities">
					<ListSkeleton rows={3} />
				</div>
			) : entities.isError && rows.length === 0 ? (
				<LoadError
					title="Entities are unavailable"
					error={entities.error}
					onRetry={() => void entities.refetch()}
					retrying={entities.isFetching}
				/>
			) : rows.length === 0 ? (
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>No entities to show</EmptyTitle>
						<EmptyDescription>
							{hasFilters
								? "No entities match these filters. Try another type or status."
								: "Entities are the people, products and other things your agents recognize. They appear here once agents or admins add them."}
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<>
					<ul className="m-0 grid list-none gap-2 p-0">
						{rows.map((entity) => (
							<li
								key={entity.id}
								className="grid gap-2 border-b border-kumo-hairline pb-2"
							>
								<div className="flex flex-wrap items-center gap-2">
									<Text className="wrap-anywhere">{entity.displayName}</Text>
									<Badge>{TYPE_LABELS[entity.entityType]}</Badge>
									{entity.status !== "active" && (
										<Badge variant="secondary">
											{STATUS_LABELS[entity.status]}
										</Badge>
									)}
									<Button
										size="sm"
										variant="secondary"
										aria-expanded={selected === entity.id}
										onClick={() =>
											setSelected(
												selected === entity.id ? undefined : entity.id,
											)
										}
									>
										{selected === entity.id ? "Hide details" : "Review entity"}
									</Button>
								</div>
								{selected === entity.id && (
									<MemoryEntityMergeReview
										entity={entity}
										dismissed={dismissed}
										onDismiss={(pair) =>
											setDismissed((previous) => new Set(previous).add(pair))
										}
									/>
								)}
							</li>
						))}
					</ul>
					{entities.isError && (
						<LoadError
							title="More entities could not be loaded"
							error={entities.error}
							onRetry={() => void entities.fetchNextPage()}
							retrying={entities.isFetchingNextPage}
						/>
					)}
					{entities.hasNextPage && (
						<div>
							<Button
								variant="secondary"
								disabled={entities.isFetchingNextPage}
								onClick={() => void entities.fetchNextPage()}
							>
								{entities.isFetchingNextPage ? "Loading…" : "Show more"}
							</Button>
						</div>
					)}
				</>
			)}
		</section>
	);
}
