import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { decisionText } from "@/shared/os-copy-decisions";
import { germanCopy } from "@/shared/os-copy-de";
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
				<strong>{germanCopy(decisionText("Saved:"), "Gespeichert:")}</strong>{" "}
				{label}
				{" · "}
				<Link href={href} variant="prose">
					{germanCopy(decisionText("View request"), "Anfrage ansehen")}
				</Link>
			</Text>
			{restoreCard && <InternalDecisionUndo target={restoreCard} />}
			{restoreFiling &&
				(filing.isSuccess ? (
					<Text role="caption" tone="success">
						{germanCopy(
							decisionText("Filing undone"),
							"Ablage rückgängig gemacht",
						)}
					</Text>
				) : (
					<Button
						variant="ghost"
						size="sm"
						disabled={filing.isPending}
						onClick={() => filing.mutate(restoreFiling)}
					>
						{germanCopy(
							decisionText("Undo filing"),
							"Ablage rückgängig machen",
						)}
					</Button>
				))}
			{filing.error && (
				<Text role="caption" tone="error">
					<span role="alert">
						{errorMessage(
							filing.error,
							germanCopy(
								decisionText("Could not undo filing."),
								"Die Ablage konnte nicht rückgängig gemacht werden.",
							),
						)}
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
