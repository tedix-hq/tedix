import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { sendKeys } from "@/lib/send-key";
import { germanCopy } from "@/shared/os-copy-de";

export function DraftNextAgenda({
	outputId,
	workspaceId,
}: {
	outputId: string;
	workspaceId: string;
}) {
	const client = useQueryClient();
	const navigate = useNavigate();
	const [sends] = useState(sendKeys);
	const submitting = useRef(false);
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	const submit = async () => {
		if (submitting.current) return;
		submitting.current = true;
		try {
			const { output } = await create.mutateAsync(
				sends.keyed({
					workspaceId,
					kind: "document",
					title: germanCopy(
						"Next meeting agenda",
						"Agenda für das nächste Treffen",
					),
					agendaFromDocumentId: outputId,
				}),
			);
			void client.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			await navigate({
				to: "/outputs/$outputId",
				params: { outputId: output.id },
			});
		} catch {
			// The mutation supplies the error and the retry reuses the send key.
		} finally {
			submitting.current = false;
		}
	};
	return (
		<div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
			{create.isError && (
				<Text role="body" tone="error" aria-live="polite">
					{germanCopy(
						"Could not draft the agenda. Try again.",
						"Die Agenda konnte nicht erstellt werden. Versuche es erneut.",
					)}
				</Text>
			)}
			<Button
				size="sm"
				variant="outline"
				disabled={create.isPending || create.isSuccess}
				onClick={() => void submit()}
			>
				{create.isPending
					? germanCopy("Drafting agenda…", "Agenda wird erstellt…")
					: germanCopy(
							"Draft next meeting agenda",
							"Nächste Meeting-Agenda entwerfen",
						)}
			</Button>
		</div>
	);
}
