import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { decisionText } from "@/shared/os-copy-decisions";
import { InternalDecisionUndo } from "./internal-decision-undo";

export type DecisionSaveReceiptData = {
	label: string;
	href: string;
	detail?: string;
	restoreCard?: Parameters<typeof InternalDecisionUndo>[0]["target"];
	restoreFiling?: Parameters<typeof osApi.workAgentSessions.fileRequest>[0];
};

export function DecisionSaveReceipt({
	label,
	href,
	detail,
	restoreCard,
	restoreFiling,
}: DecisionSaveReceiptData) {
	const client = useQueryClient();
	const filing = useMutation({
		mutationFn: (input: NonNullable<typeof restoreFiling>) =>
			osApi.workAgentSessions.fileRequest(input),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workAgentSessions.key() }),
	});
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-kumo-tint px-3 py-2">
			<Text as="p" role="caption" className="m-0 min-w-0 wrap-anywhere">
				<strong>{decisionText("Saved:")}</strong> {label}
				{" · "}
				<Link href={href} variant="prose">
					{decisionText("View request")}
				</Link>
			</Text>
			{restoreCard && <InternalDecisionUndo target={restoreCard} />}
			{restoreFiling &&
				(filing.isSuccess ? (
					<Text role="caption" tone="success">
						{decisionText("Filing undone")}
					</Text>
				) : (
					<Button
						variant="ghost"
						size="sm"
						disabled={filing.isPending}
						onClick={() => filing.mutate(restoreFiling)}
					>
						{decisionText("Undo filing")}
					</Button>
				))}
			{filing.error && (
				<Text role="caption" tone="error">
					<span role="alert">
						{errorMessage(filing.error, decisionText("Could not undo filing."))}
					</span>
				</Text>
			)}
			{detail && (
				<Text role="caption" tone="secondary">
					{detail}
				</Text>
			)}
		</div>
	);
}
