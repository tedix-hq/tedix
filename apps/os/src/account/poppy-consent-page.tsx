import { useMutation, useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { BrokerLoginPage } from "@/account/account-login";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { Button } from "@/components/kumo/button";
import { SessionBoundary } from "@/components/session-boundary";
import { osApi } from "@/lib/api";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { osQuery } from "@/lib/os-query-options";

type ConsentRequest = { organizationId: string; token: string };

function PoppyConsent({ request }: { request: ConsentRequest }) {
	const identity = useContext(OsIdentityContext);
	const preview = useQuery({
		...osQuery.poppyAgent.previewConsent.queryOptions({ input: request }),
		retry: false,
		refetchOnWindowFocus: false,
	});
	const decision = useMutation({
		mutationFn: ({ token, approved }: { token: string; approved: boolean }) =>
			osApi.poppyAgent.decideConsent({
				organizationId: request.organizationId,
				token,
				approved,
			}),
		onSuccess: ({ redirect }) => window.location.replace(redirect),
	});
	const consent = preview.data;
	const decisionDisabled =
		decision.isPending || decision.isSuccess || decision.isError;
	return (
		<IdentityJourneyFrame
			title="Approve agent access"
			description={
				consent
					? `${consent.clientName} is asking to use your ${consent.organization} account.`
					: "Review the access your personal agent is asking for."
			}
			loading={preview.isPending}
			loadingLabel="Opening the consent request…"
			error={
				preview.isError
					? "This request is unavailable. Check that you signed in to the right account, then open a fresh request from your agent."
					: decision.isError
						? "This request could not be answered. Open a fresh request from your agent."
						: null
			}
		>
			{consent && (
				<>
					{identity?.email && <p>Signed in as {identity.email}</p>}
					<p>
						Agent ID <bdi className="break-all">{consent.clientId}</bdi>
					</p>
					<ul className="list-disc space-y-1 pl-5">
						{consent.scopes.map((scope, index) => (
							<li key={index}>{scope}</li>
						))}
					</ul>
					<p>Approve only if you started this sign-in with your own agent.</p>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							disabled={decisionDisabled}
							onClick={() =>
								decision.mutate({
									approved: true,
									token: consent.decisionToken,
								})
							}
						>
							Approve
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={decisionDisabled}
							onClick={() =>
								decision.mutate({
									approved: false,
									token: consent.decisionToken,
								})
							}
						>
							Decline
						</Button>
					</div>
				</>
			)}
		</IdentityJourneyFrame>
	);
}

export function PoppyConsentPage({ organizationId, token }: ConsentRequest) {
	return (
		<SessionBoundary
			renderLogin={(brokerPrefix) => (
				<BrokerLoginPage brokerPrefix={brokerPrefix} />
			)}
		>
			<PoppyConsent request={{ organizationId, token }} />
		</SessionBoundary>
	);
}
