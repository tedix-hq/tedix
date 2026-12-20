import type { AppServerStorageRecord } from "@tedix/api-contract/schemas/os-app-runtime";
import type { ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { formatNumber } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

/**
 * Where a record lives: `state` is the durable state an app declares in its
 * manifest (os.gadget.state); `server` is what its server.js keeps with
 * `ctx.storage.kv`, read by the app host without running the app.
 */
export type Source = "state" | "server";

/** One saved record as the list shows it, whichever store holds it. */
export type Row = {
	key: string;
	/** Absent when the store cannot show the value here. */
	value?: unknown;
	detail: ReactNode;
	/** The revision a state delete must name; server keys have none. */
	revision?: number;
};

export function saveFile(file: File) {
	const url = URL.createObjectURL(file);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = file.name;
	anchor.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportFileName(title: string, source: Source) {
	const base = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${base || "app"}-${source === "server" ? "server-" : ""}data.json`;
}

export function serverDetail(record: AppServerStorageRecord) {
	if (record.omitted === "not_json")
		return "Not saved as JSON, so it cannot be shown here";
	const size = `${formatNumber(record.size)} characters`;
	return record.omitted === "too_large"
		? `${size}, too large to show here`
		: size;
}

export function StateRecordDetail({
	revision,
	updatedAt,
}: {
	revision: number;
	updatedAt: string;
}) {
	return (
		<>
			Revision {revision} · changed{" "}
			<time dateTime={updatedAt} title={absoluteTime(updatedAt)}>
				{relativeTime(updatedAt)}
			</time>
		</>
	);
}

export function AppDataRecordList({
	rows,
	openKey,
	onToggle,
	onDelete,
}: {
	rows: Row[];
	openKey: string | null;
	onToggle: (key: string) => void;
	onDelete: (record: Row) => void;
}) {
	return (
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
									onClick={() => onToggle(record.key)}
								>
									{openKey === record.key ? "Close" : "Open"}
								</Button>
							)}
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Delete ${record.key}`}
								onClick={() => onDelete(record)}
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
	);
}
