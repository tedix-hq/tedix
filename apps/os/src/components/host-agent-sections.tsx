import type { ReactNode } from "react";
import { Badge } from "./kumo/badge";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import { Skeleton } from "./kumo/skeleton";
import { ListSkeleton } from "./list-skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "./kumo/table";
import { Text } from "./kumo/text";
import { useNewestStep } from "./host-agent-updates";

export const MISSING_CLI_REPORT = Symbol();
const MISSING_CLI_REPORT_TOOLTIP =
	"this machine runs an older CLI that does not report this";

export type TableSectionRow = {
	id: string;
	cells: (ReactNode | typeof MISSING_CLI_REPORT)[];
};

export function TableSection({
	title,
	columns,
	rows,
	empty,
	pending,
}: {
	title: string;
	columns: string[];
	rows: TableSectionRow[];
	empty?: string;
	pending?: boolean;
}) {
	return (
		<Card className="min-w-0">
			<CardHeader>
				<CardTitle>{title}</CardTitle>
			</CardHeader>
			<CardContent>
				{pending && !rows.length ? (
					<ListSkeleton rows={3} rowClassName="h-10" />
				) : rows.length ? (
					<Table aria-label={title} mobileLayout="stacked" scrollLabel={title}>
						<TableHeader>
							<TableRow>
								{columns.map((column) => (
									<TableHead key={column}>{column}</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row) => (
								<TableRow key={row.id}>
									{row.cells.map((cell, index) => (
										<TableCell
											key={columns[index]}
											label={columns[index]}
											className="whitespace-normal"
											title={
												cell === MISSING_CLI_REPORT
													? MISSING_CLI_REPORT_TOOLTIP
													: undefined
											}
										>
											{cell === MISSING_CLI_REPORT ? null : cell}
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					</Table>
				) : empty ? (
					<Text tone="secondary">{empty}</Text>
				) : null}
			</CardContent>
		</Card>
	);
}

export function RunStatusBadge({
	workItemId,
	attemptId,
}: {
	workItemId: string;
	attemptId: string;
}) {
	const { data: step, isError } = useNewestStep(workItemId, attemptId);
	if (isError) return <Badge variant="secondary">Unknown</Badge>;
	if (step?.kind === "question") {
		return <Badge variant="warning">Needs you</Badge>;
	}
	if (step?.kind === "error") {
		return <Badge variant="error">Error</Badge>;
	}
	return <Badge variant="success">Running</Badge>;
}

export function RunActivity({
	workItemId,
	attemptId,
}: {
	workItemId: string;
	attemptId: string;
}) {
	const {
		data: step,
		isPending,
		isError,
	} = useNewestStep(workItemId, attemptId);
	if (isPending) return <Skeleton className="h-4 w-40" />;
	if (isError) {
		return (
			<Text as="span" role="caption" tone="secondary">
				Activity unavailable
			</Text>
		);
	}
	if (!step) return <>—</>;
	return (
		<span className="block max-w-80 truncate" title={step.text}>
			{step.text}
		</span>
	);
}
