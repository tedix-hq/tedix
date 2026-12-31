import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { OperationPicker } from "@/components/operation-picker";
import { isLocalSession } from "@/lib/local-inference";
import { osQuery } from "@/lib/os-query-options";

/** The tedis this person may give a task to. On this Mac there is only Tedi. */
export const useTaskTedis = (enabled: boolean) =>
	useQuery({
		...osQuery.workItems.listTaskTedis.queryOptions(),
		enabled: enabled && !isLocalSession(),
		staleTime: 60_000,
	});

/**
 * The choice "a tedi" in a list of who does a task, by the tedi's own name:
 * the chosen one, else the one the task goes to by default.
 */
export function taskTediLabel(
	tedis: ReturnType<typeof useTaskTedis>["data"],
	tediId: string | null,
	chosen: boolean,
): string {
	const shownId = tediId ?? tedis?.defaultTediId;
	const shown = tedis?.data.find((tedi) => tedi.id === shownId);
	if (!shown) return "Tedi";
	return chosen || tedis?.data.length === 1
		? shown.name
		: `${shown.name} or another tedi`;
}

/** Which tedi does a task once this person accepts it, and a way to change it. */
export function TaskTediChoice({
	tediId,
	disabled,
	onChange,
}: {
	/** The chosen tedi, or null while the task goes to the default one. */
	tediId: string | null;
	disabled?: boolean;
	onChange: (tediId: string) => void;
}) {
	const tedis = useTaskTedis(true);
	if (tedis.isPending)
		return (
			<Skeleton
				role="status"
				aria-label="Checking which tedi does this task"
				className="h-9"
			/>
		);
	if (tedis.isError)
		return (
			<LoadError
				title="Couldn’t check which tedi does this task"
				error={tedis.error}
				onRetry={() => void tedis.refetch()}
				retrying={tedis.isFetching}
			/>
		);
	const { data, defaultTediId } = tedis.data;
	const shownId = tediId ?? defaultTediId;
	const shown = data.find((tedi) => tedi.id === shownId);
	if (!data.length)
		return (
			<Text tone="secondary">
				There is no active tedi you can use, so the task can’t start yet.
			</Text>
		);
	return (
		<fieldset disabled={disabled} className="grid min-w-0 gap-1 pt-2">
			<Text as="span" role="body" weight="medium">
				Which tedi does it?
			</Text>
			{data.length > 1 || !shown ? (
				<OperationPicker
					label="Choose a tedi"
					options={data.map(({ id, name }) => ({
						value: id,
						label: id === defaultTediId ? `${name} (default)` : name,
					}))}
					value={shownId ?? ""}
					onSelect={(id) => {
						if (id !== shownId) onChange(id);
					}}
				/>
			) : (
				<Text>{shown.name}</Text>
			)}
			{shown ? (
				// A new tab keeps what the person typed or is deciding here.
				<Link
					className="justify-self-start"
					href={`/team/${shown.id}/authority`}
					target="_blank"
					rel="noreferrer"
				>
					See what {shown.name} may do
					<Link.ExternalIcon />
				</Link>
			) : (
				<Text tone="error">
					The chosen tedi isn’t available to you, so it can’t start this task.
					Choose another one.
				</Text>
			)}
		</fieldset>
	);
}
