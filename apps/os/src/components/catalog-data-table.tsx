import type { CatalogElement } from "@tedix/api-contract/schemas/os-catalog-surface";
import { useMemo, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import { cn } from "@/lib/utils";

export function openSafeExternalUrl(raw: string) {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === "https:") {
			window.open(parsed.href, "_blank", "noopener,noreferrer");
		}
	} catch {
		// Ignore malformed URLs.
	}
}

export function CatalogDataTable({
	element,
	rows,
}: {
	element: Extract<CatalogElement, { type: "DataTable" }>;
	rows: readonly Record<string, unknown>[];
}) {
	const [query, setQuery] = useState("");
	const [sortKey, setSortKey] = useState<string | null>(null);
	const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
	const [page, setPage] = useState(0);
	const pageSize = element.pageSize ?? 12;

	const filtered = useMemo(() => {
		const trimmed = query.trim().toLowerCase();
		const matching = trimmed
			? rows.filter((row) =>
					element.columns.some((col) =>
						String(row[col.key] ?? "")
							.toLowerCase()
							.includes(trimmed),
					),
				)
			: [...rows];
		if (!sortKey) return matching;
		const col = element.columns.find((c) => c.key === sortKey);
		if (!col) return matching;
		return [...matching].sort((a, b) => {
			const va = a[col.key];
			const vb = b[col.key];
			let cmp = 0;
			if (typeof va === "number" && typeof vb === "number") cmp = va - vb;
			else
				cmp = String(va ?? "").localeCompare(String(vb ?? ""), undefined, {
					numeric: true,
				});
			return sortDir === "asc" ? cmp : -cmp;
		});
	}, [rows, query, sortKey, sortDir, element.columns]);

	const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
	const safePage = Math.min(page, totalPages - 1);
	const slice = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize);

	return (
		<div className="flex min-w-0 flex-col gap-3">
			{element.searchable ? (
				<SearchInput
					aria-label={element.searchPlaceholder ?? `Search ${element.caption}`}
					placeholder={element.searchPlaceholder ?? "Filter rows…"}
					value={query}
					onChange={(event) => {
						setQuery(event.currentTarget.value);
						setPage(0);
					}}
					containerClassName="max-w-xs"
				/>
			) : null}
			{filtered.length === 0 ? (
				<Empty
					appearance="quiet"
					title={element.emptyTitle ?? "No matching rows"}
					description={element.emptyDescription}
				/>
			) : (
				<>
					<div className="overflow-hidden rounded-lg border border-kumo-line">
						<Table scrollLabel={element.caption}>
							<TableHeader>
								<TableRow>
									{element.columns.map((col) => {
										const canSort = col.sortable !== false;
										const isSorted = sortKey === col.key;
										return (
											<TableHead
												key={col.key}
												scope="col"
												className={cn(col.align === "end" && "text-right")}
												aria-sort={
													!canSort
														? undefined
														: isSorted
															? sortDir === "asc"
																? "ascending"
																: "descending"
															: "none"
												}
											>
												{canSort ? (
													<Button
														type="button"
														variant="ghost"
														size="sm"
														className="inline-flex !h-auto items-center gap-1 !p-0 text-inherit"
														onClick={() => {
															if (sortKey === col.key) {
																setSortDir((d) =>
																	d === "asc" ? "desc" : "asc",
																);
															} else {
																setSortKey(col.key);
																setSortDir(
																	col.align === "end" ? "desc" : "asc",
																);
															}
															setPage(0);
														}}
													>
														<span>{col.label}</span>
														{isSorted ? (
															<span aria-hidden="true">
																{sortDir === "asc" ? "↑" : "↓"}
															</span>
														) : null}
													</Button>
												) : (
													col.label
												)}
											</TableHead>
										);
									})}
								</TableRow>
							</TableHeader>
							<TableBody>
								{slice.map((row, rIdx) => (
									<TableRow key={rIdx}>
										{element.columns.map((col) => {
											const raw = row[col.key];
											const text = raw == null ? "" : String(raw);
											return (
												<TableCell
													key={col.key}
													label={col.label}
													className={cn(
														col.align === "end" && "text-right tabular-nums",
													)}
												>
													{col.format === "badge" && text ? (
														<Badge variant="secondary">{text}</Badge>
													) : col.format === "link" &&
													  /^https:\/\//i.test(text) ? (
														<Button
															variant="ghost"
															size="sm"
															onClick={() => openSafeExternalUrl(text)}
														>
															Open link
														</Button>
													) : col.format === "number" &&
													  typeof raw === "number" ? (
														formatCount(raw)
													) : (
														text
													)}
												</TableCell>
											);
										})}
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
					{totalPages > 1 ? (
						<div className="flex items-center justify-between gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={safePage === 0}
								onClick={() => setPage((p) => Math.max(0, p - 1))}
							>
								Previous
							</Button>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
							>
								{safePage * pageSize + 1}–
								{Math.min(filtered.length, (safePage + 1) * pageSize)} of{" "}
								{filtered.length}
							</Text>
							<Button
								variant="outline"
								size="sm"
								disabled={safePage >= totalPages - 1}
								onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
							>
								Next
							</Button>
						</div>
					) : null}
				</>
			)}
		</div>
	);
}
