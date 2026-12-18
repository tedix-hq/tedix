import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { AppServerStorageRecord } from "@tedix/api-contract/schemas/os-app-runtime";
import { OsGadgetStateKeySchema } from "@tedix/api-contract/schemas/os-gadget-state";
import { type ReactNode, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { formatNumber } from "@/lib/format";
import {
	appServerStorageQueryOptions,
	appStateRecordsQueryOptions,
} from "@/lib/query-options/workspace-apps";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

/** A whole-app download stops here, so one export cannot run unbounded. */
const EXPORT_PAGE_LIMIT = 100;

/**
 * Where a record lives: `state` is the durable state an app declares in its
 * manifest (os.gadget.state); `server` is what its server.js keeps with
 * `ctx.storage.kv`, read by the app host without running the app.
 */
type Source = "state" | "server";

/** One saved record as the list shows it, whichever store holds it. */
type Row = {
	key: string;
	/** Absent when the store cannot show the value here. */
	value?: unknown;
	detail: ReactNode;
	/** The revision a state delete must name; server keys have none. */
	revision?: number;
};

type AskedDelete = {
	source: Source;
	key: string;
	revision?: number;
	/** Kept for the whole ask, so a retry after a lost reply never deletes twice. */
	idempotencyKey: string;
	conflict: boolean;
};

function saveFile(file: File) {
	const url = URL.createObjectURL(file);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = file.name;
	anchor.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportFileName(title: string, source: Source) {
	const base = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${base || "app"}-${source === "server" ? "server-" : ""}data.json`;
}

function serverDetail(record: AppServerStorageRecord) {
	if (record.omitted === "not_json")
		return "Not saved as JSON, so it cannot be shown here";
	const size = `${formatNumber(record.size)} characters`;
	return record.omitted === "too_large"
		? `${size}, too large to show here`
		: size;
}

/**
 * What an app saved, for the people who build it: browse records by key
 * prefix, open a value, download everything as JSON, and delete a record.
 * A state delete names the revision it saw, so a record that changed in the
 * meantime is reported, never overwritten. A runtime app's server storage
 * has no revisions: its delete removes what the key holds now.
 */
export function AppDataBrowser({
	workspaceId,
	gadgetId,
	title,
	appState = true,
	serverStorage = false,
}: {
	workspaceId: string;
	gadgetId: string;
	title: string;
	/** The app declares durable state in its manifest. */
	appState?: boolean;
	/** The app runs server.js, which can keep its own storage. */
	serverStorage?: boolean;
}) {
	const queryClient = useQueryClient();
	const [source, setSource] = useState<Source>(appState ? "state" : "server");
	const [prefixText, setPrefixText] = useState("");
	const prefix = prefixText.trim();
	const prefixValid =
		prefix === "" ||
		(source === "state"
			? OsGadgetStateKeySchema.safeParse(prefix).success
			: prefix.length <= 512);
	const [openKey, setOpenKey] = useState<string | null>(null);
	const [asked, setAsked] = useState<AskedDelete | null>(null);
	const [exporting, setExporting] = useState(false);
	const narrowed = prefixValid && prefix ? prefix : undefined;
	const stateRecords = useInfiniteQuery({
		...appStateRecordsQueryOptions(workspaceId, gadgetId, narrowed),
		enabled: source === "state" && prefixValid,
	});
	const serverRecords = useInfiniteQuery({
		...appServerStorageQueryOptions(workspaceId, gadgetId, narrowed),
		enabled: source === "server" && prefixValid,
	});
	const records = source === "state" ? stateRecords : serverRecords;
	const rows: Row[] =
		source === "state"
			? (stateRecords.data?.pages ?? [])
					.flatMap((page) => page.items)
					.filter((record) => !record.deleted)
					.map((record) => ({
						key: record.key,
						value: record.value,
						revision: record.revision,
						detail: (
							<>
								Revision {record.revision} · changed{" "}
								<time
									dateTime={record.updatedAt}
									title={absoluteTime(record.updatedAt)}
								>
									{relativeTime(record.updatedAt)}
								</time>
							</>
						),
					}))
			: (serverRecords.data?.pages ?? [])
					.flatMap((page) => page.items)
					.map((record) => ({
						key: record.key,
						...(record.omitted ? {} : { value: record.value }),
						detail: serverDetail(record),
					}));
	const refresh = (from: Source) =>
		queryClient.invalidateQueries({
			queryKey:
				from === "state"
					? osQuery.osGadgetState.key()
					: osQuery.osAppRuntime.listStorage.key(),
		});

	const remove = useMutation({
		mutationFn: async (ask: AskedDelete) => {
			if (ask.source === "server") {
				const result = await osApi.osAppRuntime.deleteStorage({
					workspaceId,
					gadgetId,
					key: ask.key,
				});
				return result.deleted ? "deleted" : "missing";
			}
			const result = await osApi.osGadgetState.ownerDelete({
				workspaceId,
				gadgetId,
				key: ask.key,
				expectedRevision: ask.revision ?? 0,
				idempotencyKey: ask.idempotencyKey,
			});
			return result.outcome === "conflict" ? "conflict" : "deleted";
		},
		onSuccess: async (outcome, ask) => {
			await refresh(ask.source);
			if (outcome === "conflict") {
				setAsked({ ...ask, conflict: true });
				return;
			}
			toast.success(
				outcome === "missing"
					? `“${ask.key}” was already gone`
					: `Deleted “${ask.key}”`,
			);
			if (openKey === ask.key) setOpenKey(null);
			setAsked(null);
		},
	});

	/** Every page of the chosen store, up to the export limit. */
	async function readAll() {
		const exported: object[] = [];
		let after: string | undefined;
		for (let page = 0; page < EXPORT_PAGE_LIMIT; page++) {
			const input = {
				workspaceId,
				gadgetId,
				limit: 100,
				...(prefix ? { prefix } : {}),
				...(after ? { after } : {}),
			};
			let nextAfter: string | null;
			if (source === "state") {
				const result = await osApi.osGadgetState.list(input);
				exported.push(
					...result.items
						.filter((record) => !record.deleted)
						.map((record) => ({
							key: record.key,
							value: record.value,
							revision: record.revision,
							updatedAt: record.updatedAt,
						})),
				);
				nextAfter = result.nextAfter;
			} else {
				const result = await osApi.osAppRuntime.listStorage(input);
				exported.push(...result.items);
				nextAfter = result.nextAfter;
			}
			if (!nextAfter) return { exported, complete: true };
			after = nextAfter;
		}
		return { exported, complete: false };
	}

	async function exportAll() {
		setExporting(true);
		try {
			const { exported, complete } = await readAll();
			const body = {
				app: title,
				workspaceId,
				appId: gadgetId,
				...(source === "server" ? { store: "server.js storage" } : {}),
				...(prefix ? { prefix } : {}),
				exportedAt: new Date().toISOString(),
				complete,
				records: exported,
			};
			saveFile(
				new File(
					[JSON.stringify(body, null, 2)],
					exportFileName(title, source),
					{ type: "application/json" },
				),
			);
			if (!complete)
				toast.error("Downloaded the first part only", {
					description: `The file holds the first ${exported.length} records. Narrow the list with a key prefix to download the rest.`,
				});
		} catch (error) {
			toast.error("Could not download the data", {
				description: fileActionRefusal(error, "download this app's data"),
			});
		} finally {
			setExporting(false);
		}
	}

	return (
		<div className="grid min-w-0 gap-3" data-app-data>
			{appState && serverStorage && (
				<SegmentedControl
					ariaLabel="Saved data"
					value={source}
					options={[
						{ value: "state", label: "App state" },
						{ value: "server", label: "Server storage" },
					]}
					onValueChange={(next) => {
						setSource(next);
						setOpenKey(null);
					}}
				/>
			)}
			{source === "server" && (
				<Text as="p" role="label" tone="secondary">
					Records the app's server code keeps with ctx.storage.kv. Opening this
					list does not run the app.
				</Text>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<SearchInput
					aria-label="Key starts with"
					containerClassName="min-w-0 flex-1"
					placeholder="Key starts with…"
					value={prefixText}
					maxLength={160}
					onChange={(event) => setPrefixText(event.target.value)}
				/>
				<Button
					variant="outline"
					size="sm"
					disabled={exporting || !prefixValid}
					onClick={() => void exportAll()}
				>
					{exporting ? "Preparing file…" : "Download JSON"}
				</Button>
			</div>
			{!prefixValid ? (
				<Text as="p" role="label" tone="secondary" data-app-data-prefix-hint>
					{source === "state"
						? "Keys start with a letter or digit and use only letters, digits and . _ : / -"
						: "Search with at most 512 characters."}
				</Text>
			) : records.isPending ? (
				<ListSkeleton rows={3} rowClassName="h-12" />
			) : records.isError && !records.data ? (
				<LoadError
					help={fileActionRefusal(records.error, "show this app's data")}
					onRetry={() => void records.refetch()}
					retryLabel="Try again"
					retrying={records.isFetching}
				/>
			) : rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary" data-app-data-empty>
					{prefix
						? `No saved records start with “${prefix}”.`
						: source === "state"
							? `“${title}” has not saved any data yet.`
							: `“${title}” has not saved any data on its server yet.`}
				</Text>
			) : (
				<ol className="grid gap-1" aria-label="Saved records">
					{rows.map((record) => (
						<Surface
							render={<li />}
							key={record.key}
							data-app-data-key={record.key}
							className="grid gap-2 p-3"
						>
							<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
								<div className="grid min-w-0 gap-0.5">
									<code
										className="truncate font-mono type-tedix-body"
										title={record.key}
									>
										{record.key}
									</code>
									<Text as="span" role="label" tone="secondary">
										{record.detail}
									</Text>
								</div>
								<div className="flex gap-1">
									{"value" in record && (
										<Button
											variant="ghost"
											size="sm"
											aria-expanded={openKey === record.key}
											aria-label={`${openKey === record.key ? "Close" : "Open"} ${record.key}`}
											onClick={() =>
												setOpenKey(openKey === record.key ? null : record.key)
											}
										>
											{openKey === record.key ? "Close" : "Open"}
										</Button>
									)}
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Delete ${record.key}`}
										onClick={() => {
											remove.reset();
											setAsked({
												source,
												key: record.key,
												revision: record.revision,
												idempotencyKey: crypto.randomUUID(),
												conflict: false,
											});
										}}
									>
										Delete
									</Button>
								</div>
							</div>
							{openKey === record.key && "value" in record && (
								<pre className="max-h-64 overflow-auto rounded-md bg-kumo-recessed p-2 font-mono type-tedix-caption whitespace-pre-wrap break-all">
									{JSON.stringify(record.value, null, 2)}
								</pre>
							)}
						</Surface>
					))}
				</ol>
			)}
			{prefixValid && records.hasNextPage && (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={records.isFetchingNextPage}
						onClick={() => void records.fetchNextPage()}
					>
						{records.isFetchingNextPage ? "Loading…" : "Show more"}
					</Button>
					{records.isFetchNextPageError && (
						<>
							<p role="alert" className="type-tedix-caption text-kumo-danger">
								Could not load more records.
							</p>
							<Button
								variant="ghost"
								size="sm"
								disabled={records.isFetchingNextPage}
								onClick={() => void records.fetchNextPage()}
							>
								Retry
							</Button>
						</>
					)}
				</div>
			)}
			<ConfirmDialog
				open={asked !== null}
				onOpenChange={(open) => !open && setAsked(null)}
				title={`Delete “${asked?.key ?? ""}”?`}
				description={
					asked?.conflict
						? `“${asked.key}” changed after you opened it, so nothing was deleted. The list now shows its latest version; check it and delete again if you still want to.`
						: asked?.source === "server"
							? `“${title}” loses whatever its server keeps under this key now. The app can save it again later; the deletion cannot be undone.`
							: `“${title}” loses this saved record. The app can save it again later; the deletion cannot be undone.`
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				confirmDisabled={asked?.conflict === true}
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => asked && remove.mutate(asked)}
			/>
		</div>
	);
}
