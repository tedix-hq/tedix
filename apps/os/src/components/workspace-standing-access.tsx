import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";
import type { ReviewWorkspaceStandingAccessResultSchema } from "@tedix/api-contract/schemas/workspace-available-connections";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Review = z.infer<typeof ReviewWorkspaceStandingAccessResultSchema>;

export function WorkspaceStandingAccess({
	workspaceId,
	resourceId,
}: {
	workspaceId: string;
	resourceId: string;
}) {
	const role = useOsOperationalContext().data?.authority.role;
	const [review, setReview] = useState<Review>();
	const api = osApi.osWorkspaces.resources;
	const change = useMutation({
		mutationFn: async (action: "preview" | "allow" | { revoke: string }) => {
			const scope = { workspaceId, resourceId };
			if (typeof action === "object")
				await api.revokeStandingAccess({ workspaceId, grantId: action.revoke });
			if (action === "allow" && review)
				return api.reviewStandingAccess({
					...scope,
					tools: review.actions.map(({ tool }) => tool),
					expectedReview: review.review,
				});
			return api.reviewStandingAccess(scope);
		},
		onSuccess: setReview,
	});
	if (role !== "owner" && role !== "admin") return null;
	const grants = new Map<string, string[]>();
	for (const action of review?.actions ?? []) {
		if (action.grantId)
			grants.set(action.grantId, [
				...(grants.get(action.grantId) ?? []),
				action.label,
			]);
	}
	return (
		<div className="mt-2 grid gap-2">
			{review ? (
				<>
					{review.actions.length === 0 ? (
						<Text role="caption">
							No actions on this account are available for standing approval.
						</Text>
					) : (
						<>
							<Text role="body">
								Allow workspace agents with access to this account to repeat
								these actions until you withdraw permission. Scheduled and
								agent-started runs can then also read this account.
							</Text>
							<ul className="list-disc pl-5">
								{review.actions.map(({ tool, label, grantId }) => (
									<li key={tool}>
										{label}
										{grantId ? " · Allowed" : ""}
									</li>
								))}
							</ul>
							{review.actions.some(({ grantId }) => !grantId) && (
								<Button
									size="sm"
									disabled={change.isPending}
									onClick={() => change.mutate("allow")}
								>
									Allow these actions
								</Button>
							)}
							{[...grants].map(([id, labels]) => (
								<Button
									key={id}
									size="sm"
									variant="outline"
									disabled={change.isPending}
									aria-label={`Withdraw permission for ${labels.join(", ")}`}
									onClick={() => change.mutate({ revoke: id })}
								>
									Withdraw permission
								</Button>
							))}
						</>
					)}
				</>
			) : (
				<Button
					size="sm"
					variant="outline"
					disabled={change.isPending}
					onClick={() => change.mutate("preview")}
				>
					Review automatic actions
				</Button>
			)}
			{change.isError && (
				<div role="alert">
					<Text role="caption" tone="error">
						{errorMessage(change.error)}
					</Text>
					<Button
						size="sm"
						variant="outline"
						onClick={() => change.mutate("preview")}
					>
						Review again
					</Button>
				</div>
			)}
		</div>
	);
}
