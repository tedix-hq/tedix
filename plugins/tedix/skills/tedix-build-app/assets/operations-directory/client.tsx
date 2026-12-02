import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	Alert,
	Badge,
	Button,
	Card,
	DataTable,
	Icon,
	Page,
	SegmentedControl,
	Skeleton,
	Stack,
} from "@tedix/gadget-ui";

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

function DirectoryApp() {
	const [loading, setLoading] = useState(true);
	const [busyId, setBusyId] = useState("");
	const [error, setError] = useState("");
	const [copy, setCopy] = useState<Record<string, any>>({});
	const [items, setItems] = useState<Array<Record<string, any>>>([]);
	const [filter, setFilter] = useState("all");

	const load = async () => {
		setLoading(true);
		setError("");
		try {
			const ctx = await (window as any).tedix.call("context");
			setCopy(ctx.settings?.copy ?? {});
			document.documentElement.lang = ctx.settings?.locale ?? "en";
			const rows = await (window as any).tedix.call("app.call", {
				method: "listItems",
				args: [],
			});
			setItems(Array.isArray(rows) ? rows : []);
		} catch (err: any) {
			setError(err?.code ?? err?.message ?? "failed");
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void load();
	}, []);

	const advance = async (row: Record<string, any>) => {
		const next = NEXT_STATUS[row.status] ?? "open";
		setBusyId(row.id);
		try {
			await (window as any).tedix.call("app.call", {
				method: "setStatus",
				args: [row.id, next],
			});
			setItems((prev) =>
				prev.map((item) =>
					item.id === row.id ? { ...item, status: next } : item,
				),
			);
		} catch (err: any) {
			setError(err?.code ?? err?.message ?? "failed");
		} finally {
			setBusyId("");
		}
	};

	const visible =
		filter === "all" ? items : items.filter((item) => item.status === filter);
	const statusLabels = copy.statusLabels ?? {};

	if (loading) {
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
				<Button onClick={() => void load()}>
					<Icon name="refresh" size={15} />
					<span>{copy.reload ?? "Reload"}</span>
				</Button>
			}
		>
			{error ? <Alert>{copy.failed ?? error}</Alert> : null}
			<Stack direction="horizontal" gap="sm">
				<SegmentedControl
					label={copy.filterLabel ?? "Status"}
					items={
						copy.filters ?? [
							["all", "All"],
							["open", "Open"],
							["done", "Done"],
						]
					}
					value={filter}
					onChange={setFilter}
				/>
			</Stack>
			<Card>
				<DataTable
					caption={copy.tableCaption ?? "Items"}
					searchable={true}
					searchPlaceholder={copy.searchPlaceholder ?? "Search…"}
					empty={copy.empty ?? "No items"}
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
									disabled={busyId === row.id}
									onClick={() => void advance(row)}
								>
									{copy.advance ?? "Advance"}
								</Button>
							),
						},
					]}
				/>
			</Card>
		</Page>
	);
}

createRoot(document.getElementById("app")!).render(<DirectoryApp />);
