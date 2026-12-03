import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	Alert,
	Badge,
	Button,
	Card,
	DataTable,
	EmptyState,
	Icon,
	Page,
	SegmentedControl,
	Skeleton,
	Stack,
	Status,
	useFocusAnchor,
} from "@tedix/gadget-ui";

const ALLOWED_STATUS = new Set(["open", "in_progress", "done"]);

const NEXT_STATUS: Record<string, string> = {
	open: "in_progress",
	in_progress: "done",
	done: "open",
};

const TONE_BY_STATUS: Record<string, string> = {
	open: "warning",
	in_progress: "accent",
	done: "success",
};

interface SheetRowItem {
	id: string;
	title: string;
	owner: string;
	priority: string;
}

function parseSheetItems(
	content: any,
	cols: Record<string, any>,
): SheetRowItem[] {
	if (!content || typeof content !== "object") return [];
	const headers: string[] = Array.isArray(content.columns)
		? content.columns.map((c: any) => String(c ?? "").trim())
		: ((content.workbook?.sheets?.[0]?.rows?.[0] ?? []) as any[]).map(
				(c: any) =>
					String(
						c && typeof c === "object" ? (c.value ?? c.input ?? "") : (c ?? ""),
					).trim(),
			);
	const dataRows: any[][] = Array.isArray(content.columns)
		? (content.rows ?? [])
		: ((content.workbook?.sheets?.[0]?.rows ?? []).slice(1) as any[][]);
	if (!headers.length || !dataRows.length) return [];

	const idxOf = (name: string) => headers.indexOf(name);
	const idIdx = idxOf(cols.id ?? "ID");
	const titleIdx = idxOf(cols.title ?? "Title");
	const ownerIdx = idxOf(cols.owner ?? "Owner");
	const prioIdx = idxOf(cols.priority ?? "Priority");

	return dataRows.map((cells: any[], rIdx) => {
		const cellVal = (i: number) => {
			if (i < 0) return "";
			const cell = cells?.[i];
			return String(
				cell && typeof cell === "object"
					? (cell.value ?? cell.input ?? "")
					: (cell ?? ""),
			);
		};
		const id = cellVal(idIdx) || `row-${rIdx + 1}`;
		return {
			id,
			title: cellVal(titleIdx),
			owner: cellVal(ownerIdx),
			priority: cellVal(prioIdx),
		};
	});
}

function normalizeStatuses(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const next: Record<string, string> = {};
	for (const [id, status] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof status === "string" && ALLOWED_STATUS.has(status)) {
			next[id] = status;
		}
	}
	return next;
}

function DirectoryApp() {
	const [initialLoading, setInitialLoading] = useState(true);
	const [reloading, setReloading] = useState(false);
	const [syncingStatuses, setSyncingStatuses] = useState(false);
	const [busyId, setBusyId] = useState("");
	const [error, setError] = useState("");
	const [role, setRole] = useState("use");
	const [copy, setCopy] = useState<Record<string, any>>({});
	const [sheetRows, setSheetRows] = useState<SheetRowItem[]>([]);
	const [statuses, setStatuses] = useState<Record<string, string>>({});
	const [filter, setFilter] = useState("all");

	const mountedRef = useRef(true);
	const loadSeqRef = useRef(0);
	const dirtyStatusesRef = useRef<Record<string, string>>({});

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const load = async () => {
		const seq = ++loadSeqRef.current;
		dirtyStatusesRef.current = {};
		setReloading(true);
		setError("");

		try {
			const ctx = await (window as any).tedix.call("context");
			if (!mountedRef.current || seq !== loadSeqRef.current) return;

			const settings = ctx.settings ?? {};
			setCopy(settings.copy ?? {});
			setRole(String(ctx.role ?? "use"));
			document.documentElement.lang = settings.locale ?? "en";

			const slot = String(settings.slot ?? "");
			if (!slot) throw { code: "slot_unbound" };

			// Start sheet read and KV status hydration in parallel so initial table paint
			// never blocks on Dynamic Worker Durable Object cold start.
			const sheetPromise = (window as any).tedix.call("outputs.read", { slot });
			const canCallApp = ctx.role !== "viewer";
			if (canCallApp) {
				setSyncingStatuses(true);
				void (window as any).tedix
					.call("app.call", { method: "getStatuses", args: [] })
					.then((kvRaw: unknown) => {
						if (!mountedRef.current || seq !== loadSeqRef.current) return;
						const hydrated = normalizeStatuses(kvRaw);
						setStatuses({ ...hydrated, ...dirtyStatusesRef.current });
					})
					.catch((err: any) => {
						if (!mountedRef.current || seq !== loadSeqRef.current) return;
						setError(err?.code ?? err?.message ?? "failed");
					})
					.finally(() => {
						if (mountedRef.current && seq === loadSeqRef.current) {
							setSyncingStatuses(false);
						}
					});
			} else {
				setSyncingStatuses(false);
			}

			const content = await sheetPromise;
			if (!mountedRef.current || seq !== loadSeqRef.current) return;
			setSheetRows(parseSheetItems(content, settings.columns ?? {}));
		} catch (err: any) {
			if (!mountedRef.current || seq !== loadSeqRef.current) return;
			setSyncingStatuses(false);
			setError(err?.code ?? err?.message ?? "failed");
		} finally {
			if (mountedRef.current && seq === loadSeqRef.current) {
				setInitialLoading(false);
				setReloading(false);
			}
		}
	};

	useEffect(() => {
		void load();
	}, []);

	const items = useMemo(
		() =>
			sheetRows.map((row) => ({
				...row,
				status: statuses[row.id] ?? "open",
			})),
		[sheetRows, statuses],
	);

	const visible = useMemo(
		() =>
			filter === "all" ? items : items.filter((item) => item.status === filter),
		[items, filter],
	);

	useFocusAnchor({
		anchor: `filter/${filter}`,
		label: `${copy.title ?? "Queue"} · ${filter}`,
		context: `${visible.length} shown`,
	});

	const advance = async (row: Record<string, any>) => {
		if (role === "viewer") return;
		const next = NEXT_STATUS[row.status] ?? "open";
		setBusyId(row.id);
		setError("");
		try {
			await (window as any).tedix.call("app.call", {
				method: "setStatus",
				args: [row.id, next],
			});
			dirtyStatusesRef.current[row.id] = next;
			if (mountedRef.current) {
				setStatuses((prev) => ({ ...prev, [row.id]: next }));
			}
		} catch (err: any) {
			if (mountedRef.current) {
				setError(copy.saveFailed ?? err?.code ?? err?.message ?? "failed");
			}
		} finally {
			if (mountedRef.current) {
				setBusyId("");
			}
		}
	};

	const statusLabels = copy.statusLabels ?? {};

	if (initialLoading) {
		return (
			<Page title={copy.title ?? "Queue"}>
				<Skeleton lines={4} height={24} />
			</Page>
		);
	}

	return (
		<Page
			title={copy.title}
			subtitle={copy.subtitle}
			actions={
				<Button disabled={reloading} onClick={() => void load()}>
					<Icon name="refresh" size={15} />
					<span>{copy.reload ?? "Reload"}</span>
				</Button>
			}
		>
			{error ? <Alert>{copy.failed ?? error}</Alert> : null}
			{sheetRows.length > 0 ? (
				<>
					<Stack direction="horizontal" gap="sm">
						<SegmentedControl
							label={copy.filterLabel ?? "Status"}
							items={
								copy.filters ?? [
									["all", "All"],
									["open", "Open"],
									["in_progress", "In progress"],
									["done", "Done"],
								]
							}
							value={filter}
							onChange={setFilter}
						/>
						{syncingStatuses ? (
							<Status>{copy.syncing ?? "Syncing shared statuses…"}</Status>
						) : null}
					</Stack>
					<Card>
						<DataTable
							caption={copy.tableCaption ?? "Items"}
							searchable={true}
							searchLabel={copy.searchLabel ?? ""}
							searchPlaceholder={copy.searchPlaceholder ?? "Search…"}
							empty={copy.empty ?? "No items match this filter."}
							rows={visible}
							columns={[
								{ key: "title", label: copy.colTitle ?? "Item" },
								{ key: "owner", label: copy.colOwner ?? "Owner" },
								{ key: "priority", label: copy.colPriority ?? "Priority" },
								{
									key: "status",
									label: copy.colStatus ?? "Status",
									render: (row: any) => (
										<Badge tone={TONE_BY_STATUS[row.status] ?? ""}>
											{statusLabels[row.status] ?? row.status}
										</Badge>
									),
								},
								{
									key: "id",
									label: copy.colAction ?? "Update",
									sortable: false,
									end: true,
									render: (row: any) => (
										<Button
											disabled={role === "viewer" || busyId === row.id}
											onClick={() => void advance(row)}
										>
											{copy.advance ?? "Advance"}
										</Button>
									),
								},
							]}
						/>
					</Card>
				</>
			) : !error ? (
				<Card>
					<EmptyState
						title={copy.emptySheetTitle ?? copy.empty ?? "No items yet"}
						body={copy.emptySheetBody ?? ""}
					/>
				</Card>
			) : null}
		</Page>
	);
}

createRoot(document.getElementById("app")!).render(<DirectoryApp />);
