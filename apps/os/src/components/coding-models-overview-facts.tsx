import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { formatUsd } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import {
	MoreInfo,
	type KeyHint,
	type ProviderSpend,
	type QueryState,
} from "./coding-models-shared";
import { SpendBar } from "./coding-models-spend-bar";

export function Fact({
	term,
	children,
}: {
	term: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4">
			<dt className="text-kumo-subtle type-tedix-label">{term}</dt>
			<dd className="m-0 flex min-w-0 flex-wrap items-center gap-2 break-words type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

export function KeyFact({
	keyHint,
	onReplace,
	busy,
}: {
	keyHint: KeyHint;
	onReplace?: () => void;
	busy: boolean;
}) {
	switch (keyHint.state) {
		case "hint":
			return (
				<Text as="span" tone="mono">
					{keyHint.hint ?? "Stored"}
				</Text>
			);
		case "loading":
			return (
				<Skeleton
					className="h-5 w-24"
					role="status"
					aria-busy="true"
					aria-label="Loading the key"
				/>
			);
		case "unavailable":
			return (
				<>
					<span>Key could not be loaded</span>
					<Button
						size="sm"
						variant="outline"
						disabled={keyHint.isFetching}
						onClick={keyHint.onRetry}
					>
						Try again
					</Button>
				</>
			);
		case "not_permitted":
			return <span>Only owners and admins see the hint</span>;
		case "missing":
			return (
				<>
					<Badge variant="warning">Missing</Badge>
					<span>
						{onReplace
							? "Calls fail until you replace the key."
							: "Calls fail until an owner replaces the key."}
					</span>
					{onReplace && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={onReplace}
						>
							Replace key
						</Button>
					)}
				</>
			);
	}
}

export function SpendFacts({
	spend,
	spendState,
	limit,
}: {
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	limit: number | undefined;
}) {
	return spendState.isPending ? (
		<Fact term="This month">
			<Skeleton
				className="h-5 w-48"
				role="status"
				aria-busy="true"
				aria-label="Loading this month's usage"
			/>
		</Fact>
	) : spendState.isError ? (
		<Fact term="This month">
			<span>Usage could not be loaded</span>
			<Button
				size="sm"
				variant="outline"
				disabled={spendState.isFetching}
				onClick={() => spendState.refetch()}
			>
				Try again
			</Button>
		</Fact>
	) : (
		<>
			<Fact term="Last call">
				{spend?.lastSuccessAt
					? absoluteTime(spend.lastSuccessAt)
					: "None recorded this month"}
			</Fact>
			<Fact term="Last error">
				{spend?.lastErrorAt ? (
					<>
						{absoluteTime(spend.lastErrorAt)}
						<MoreInfo label="About the last error">
							The call asked for {spend.lastErrorModel ?? "an unknown model"}.
							Tedix records when calls fail, not the provider's message; see
							your provider's logs for the full error.
						</MoreInfo>
					</>
				) : (
					"None recorded this month"
				)}
			</Fact>
			<Fact term="This month">
				{limit !== undefined ? (
					<SpendBar costUsd={spend?.costUsd ?? 0} limitUsd={limit} />
				) : (
					<>{formatUsd(spend?.costUsd ?? 0)} · no spend limit</>
				)}
			</Fact>
		</>
	);
}
