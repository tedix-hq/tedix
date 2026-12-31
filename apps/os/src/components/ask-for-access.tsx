import { useShareCopy } from "@/components/guest-app-copy";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

/**
 * Sends the owner one request for access. Pressing it again later is safe:
 * the server keeps one open request for each person and thing.
 */
export function AskForAccess({
	target,
	label,
}: {
	target:
		| { workspaceId: string; role: "use" | "build" }
		| { publicId: string; fileRole?: "comment" | "edit" };
	label?: string;
}) {
	const { t } = useShareCopy();
	const ask = useMutation(osQuery.osCollaborators.askAccess.mutationOptions());
	if (ask.isSuccess)
		return (
			<Text as="p" role="label" className="m-0" aria-live="polite">
				{t(ask.data.isNew ? "share_asked" : "share_asked_already")}
			</Text>
		);
	return (
		<div className="grid justify-items-start gap-2">
			<Button
				type="button"
				size="sm"
				variant="outline"
				loading={ask.isPending}
				onClick={() => {
					if (!ask.isPending) ask.mutate(target);
				}}
			>
				{label ?? t("share_ask_access")}
			</Button>
			{ask.isError ? (
				<Text
					as="p"
					role="label"
					tone="error"
					className="m-0"
					aria-live="polite"
				>
					{errorMessage(ask.error, t("share_ask_failed"))}
				</Text>
			) : null}
		</div>
	);
}
