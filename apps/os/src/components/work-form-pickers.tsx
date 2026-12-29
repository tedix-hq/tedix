import type { AnyFieldApi } from "@tanstack/react-form";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import {
	workCaseListQueryOptions,
	workItemListQueryOptions,
} from "@/lib/query-options/work";
import { useWorkPrincipalDirectory } from "./work-operations-shared";
import { OperationPicker, type PickerStatus } from "./operation-picker";

type Option = { value: string; label: string };

/** Choices from a read, plus whether that read is loading or failed. */
export type PickerSource = {
	options: Option[];
	status: PickerStatus;
	retry: () => void;
};

function pickerStatus(query: UseQueryResult<unknown>): PickerStatus {
	if (query.data !== undefined) return "ready";
	if (query.isError) return "error";
	return "loading";
}

/** A TanStack form field that stores the chosen id but shows only names. */
export function FormPicker({
	field,
	label,
	options,
	status,
	onRetry,
	onSearch,
	selectedLabel,
	disabled,
}: {
	field: AnyFieldApi;
	label: string;
	options: Option[];
	status?: PickerStatus;
	onRetry?: () => void;
	onSearch?: (text: string) => void;
	selectedLabel?: string;
	disabled?: boolean;
}) {
	return (
		<div
			className={
				disabled
					? "pointer-events-none grid min-w-0 opacity-60"
					: "grid min-w-0"
			}
		>
			<OperationPicker
				label={label}
				options={options}
				status={status}
				onRetry={onRetry}
				value={(field.state.value as string) ?? ""}
				onSelect={(id) => field.handleChange(id)}
				onSearch={onSearch}
				selectedLabel={selectedLabel}
			/>
		</div>
	);
}

/** Work Items by title; typing searches the organization. */
export function useWorkItemOptions() {
	const [search, setSearch] = useState("");
	const text = search.trim();
	const items = useQuery(
		workItemListQueryOptions({
			limit: 20,
			...(text.length >= 2 ? { titleContains: text } : {}),
		}),
	);
	const options = (items.data?.data ?? []).map((item) => ({
		value: item.id,
		label: item.title,
	}));
	const versions = new Map(
		(items.data?.data ?? []).map((item) => [item.id, item.version] as const),
	);
	return {
		options,
		status: pickerStatus(items),
		retry: () => void items.refetch(),
		onSearch: setSearch,
		versions,
	};
}

/** Projects by name. */
export function useProjectOptions(): PickerSource {
	const portfolio = useQuery(projectPortfolioQueryOptions());
	const options = useMemo(
		() =>
			(portfolio.data?.data ?? [])
				.map((row) => ({ value: row.project.id, label: row.project.name }))
				.sort((a, b) => a.label.localeCompare(b.label)),
		[portfolio.data],
	);
	return {
		options,
		status: pickerStatus(portfolio),
		retry: () => void portfolio.refetch(),
	};
}

/** Epics by title. */
export function useEpicOptions(): PickerSource {
	const cases = useQuery(workCaseListQueryOptions());
	return {
		options: (cases.data?.data ?? []).map((row) => ({
			value: row.id,
			label: row.title,
		})),
		status: pickerStatus(cases),
		retry: () => void cases.refetch(),
	};
}

/** People, tedis or agents by name, for the given principal kind. */
export function usePrincipalOptions(
	type: string,
	excludedUserId?: string,
): PickerSource {
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization?.id;
	const { names, members, tedis, external } = useWorkPrincipalDirectory(
		organizationId,
		excludedUserId,
	);
	const options = useMemo(() => {
		const seen = new Set<string>();
		const out: Option[] = [];
		for (const [key, label] of names) {
			if (!key.startsWith(`${type}:`)) continue;
			// Members are keyed by two ids with one name; list each person once.
			const id = key.slice(type.length + 1);
			if (seen.has(`${label}`) && type === "user") continue;
			seen.add(label);
			out.push({ value: id, label });
		}
		return out.sort((a, b) => a.label.localeCompare(b.label));
	}, [names, type]);
	const reads: UseQueryResult<unknown>[] = !organizationId
		? [context]
		: type === "user"
			? [members]
			: type === "tedi"
				? [tedis]
				: [members, external];
	const failed = reads.filter((read) => pickerStatus(read) === "error");
	return {
		options,
		status: failed.length
			? "error"
			: reads.some((read) => pickerStatus(read) === "loading")
				? "loading"
				: "ready",
		retry: () => {
			for (const read of failed) void read.refetch();
		},
	};
}
