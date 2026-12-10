import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import {
	OsGadgetStateKeySchema,
	type OsGadgetStateRecord,
} from "@tedix/api-contract/schemas/os-gadget-state";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { SearchInput } from "@/components/kumo/search-input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { appStateRecordsQueryOptions, osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

/** A whole-app download stops here, so one export cannot run unbounded. */
const EXPORT_PAGE_LIMIT = 100;

type AskedDelete = {
	key: string;
	revision: number;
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
	URL.revokeObjectURL(url);
}

function exportFileName(title: string) {
	const base = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${base || "app"}-data.json`;
}

/**
 * What an app saved, for the people who build it: browse records by key
 * prefix, open a value, download everything as JSON, and delete a record.
 * A delete names the revision it saw, so a record that changed in the
 * meantime is reported, never overwritten.
 */
export function AppDataDialog({
	workspaceId,
	gadgetId,
	title,
	onClose,
}: {
	workspaceId: string;
	gadgetId: string;
	title: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [prefixText, setPrefixText] = useState("");
	const prefix = prefixText.trim();
	const prefixValid =
		prefix === "" || OsGadgetStateKeySchema.safeParse(prefix).success;
	const [openKey, setOpenKey] = useState<string | null>(null);
	const [asked, setAsked] = useState<AskedDelete | null>(null);
	const [exporting, setExporting] = useState(false);
	const records = useInfiniteQuery({
		...appStateRecordsQueryOptions(
			workspaceId,
			gadgetId,
			prefixValid && prefix ? prefix : undefined,
		),
		enabled: prefixValid,
	});
	const rows = (records.data?.pages ?? [])
		.flatMap((page) => page.items)
		.filter((record) => !record.deleted);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.osGadgetState.key() });

	const remove = useMutation({
		mutationFn: (ask: AskedDelete) =>
			osApi.osGadgetState.ownerDelete({
				workspaceId,
				gadgetId,
				key: ask.key,
				expectedRevision: ask.revision,
				idempotencyKey: ask.idempotencyKey,
			}),
		onSuccess: async (result, ask) => {
			await refresh();
			if (result.outcome === "conflict") {
				setAsked({ ...ask, conflict: true });
				return;
			}
			toast.success(`Deleted “${ask.key}”`);
			if (openKey === ask.key) setOpenKey(null);
			setAsked(null);
		},
	});

	async function exportAll() {
		setExporting(true);
		try {
			const exported: OsGadgetStateRecord[] = [];
			let after: string | undefined;
			let complete = false;
			for (let page = 0; page < EXPORT_PAGE_LIMIT; page++) {
				const result = await osApi.osGadgetState.list({
					workspaceId,
					gadgetId,
					limit: 100,
					...(prefix ? { prefix } : {}),
					...(after ? { after } : {}),
				});
				exported.push(...result.items.filter((record) => !record.deleted));
				if (!result.nextAfter) {
					complete = true;
					break;
				}
				after = result.nextAfter;
			}
			const body = {
				app: title,
				workspaceId,
				appId: gadgetId,
				...(prefix ? { prefix } : {}),
				exportedAt: new Date().toISOString(),
				complete,
				records: exported.map((record) => ({
					key: record.key,
					value: record.value,
					revision: record.revision,
					updatedAt: record.updatedAt,
				})),
			};
			saveFile(
				new File([JSON.stringify(body, null, 2)], exportFileName(title), {
					type: "application/json",
				}),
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
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>App data</DialogTitle>
					<DialogDescription>
						{`What “${title}” saved. Only people who can build this app see it.`}
					</DialogDescription>
				</DialogHeader>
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
						Keys start with a letter or digit and use only letters, digits and .
						_ : / -
					</Text>
				) : records.isPending ? (
					<ListSkeleton rows={3} rowClassName="h-12" />
				) : records.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							{fileActionRefusal(records.error, "show this app's data")}
						</AlertDescription>
					</Alert>
				) : rows.length === 0 ? (
					<Text as="p" role="body" tone="secondary" data-app-data-empty>
						{prefix
							? `No saved records start with “${prefix}”.`
							: `“${title}” has not saved any data yet.`}
					</Text>
				) : (
					<ol
						className="grid max-h-[60vh] gap-1 overflow-y-auto"
						aria-label="Saved records"
					>
						{rows.map((record) => (
							<Surface
								render={<li />}
								key={record.key}
								data-app-data-key={record.key}
								className="grid gap-2 p-3"
							>
								<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
									<div className="grid min-w-0 gap-0.5">
										<code className="truncate font-mono text-sm">
											{record.key}
										</code>
										<Text as="span" role="label" tone="secondary">
											Revision {record.revision} · changed{" "}
											<time
												dateTime={record.updatedAt}
												title={absoluteTime(record.updatedAt)}
											>
												{relativeTime(record.updatedAt)}
											</time>
										</Text>
									</div>
									<div className="flex gap-1">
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
										<Button
											variant="ghost"
											size="sm"
											aria-label={`Delete ${record.key}`}
											onClick={() => {
												remove.reset();
												setAsked({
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
								{openKey === record.key && (
									<pre className="max-h-64 overflow-auto rounded-md bg-kumo-recessed p-2 font-mono text-xs whitespace-pre-wrap break-all">
										{JSON.stringify(record.value, null, 2)}
									</pre>
								)}
							</Surface>
						))}
					</ol>
				)}
				{records.hasNextPage && (
					<Button
						variant="outline"
						size="sm"
						className="justify-self-start"
						disabled={records.isFetchingNextPage}
						onClick={() => void records.fetchNextPage()}
					>
						{records.isFetchingNextPage ? "Loading…" : "Show more"}
					</Button>
				)}
				<ConfirmDialog
					open={asked !== null}
					onOpenChange={(open) => !open && setAsked(null)}
					title={`Delete “${asked?.key ?? ""}”?`}
					description={
						asked?.conflict
							? `“${asked.key}” changed after you opened it, so nothing was deleted. The list now shows its latest version; check it and delete again if you still want to.`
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
			</DialogContent>
		</Dialog>
	);
}
