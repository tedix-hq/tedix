import { useMutation, useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { BrokerLoginPage } from "@/account/account-login";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SessionBoundary } from "@/components/session-boundary";
import { osApi } from "@/lib/api";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { osQuery } from "@/lib/os-query-options";

type ConsentRequest = { organizationId: string } & (
	| { token: string }
	| { userCode: string }
);

function PoppyConsent({
	request,
	changeCode,
}: {
	request: ConsentRequest;
	changeCode?: () => void;
}) {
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
		onSuccess: ({ redirect }) => {
			if (redirect) window.location.replace(redirect);
		},
	});
	const consent = preview.data;
	const decisionDisabled =
		decision.isPending || decision.isSuccess || decision.isError;
	if (decision.isSuccess && decision.data.redirect === null) {
		return (
			<IdentityJourneyFrame
				title={
					decision.variables.approved
						? "Agent access approved"
						: "Agent access declined"
				}
				description="You can return to your device."
				children={null}
			/>
		);
	}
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
					? changeCode
						? "This code is unavailable. Check the code on your device and the account you signed in with."
						: "This request is unavailable. Check that you signed in to the right account, then open a fresh request from your agent."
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
			{changeCode && !decision.isPending && !decision.isSuccess && (
				<Button type="button" variant="outline" onClick={changeCode}>
					Enter a different code
				</Button>
			)}
		</IdentityJourneyFrame>
	);
}

function PoppyDeviceConsent({ organizationId }: { organizationId: string }) {
	const [code, setCode] = useState("");
	const [submitted, setSubmitted] = useState(false);
	if (submitted) {
		return (
			<PoppyConsent
				request={{ organizationId, userCode: code }}
				changeCode={() => setSubmitted(false)}
			/>
		);
	}
	return (
		<IdentityJourneyFrame
			title="Connect your device"
			description="Enter the code shown by your personal agent."
		>
			<form
				className="space-y-4"
				onSubmit={(event) => {
					event.preventDefault();
					setSubmitted(true);
				}}
			>
				<label className="block space-y-1">
					<span>Device code</span>
					<Input
						value={code}
						onChange={(event) => setCode(event.target.value)}
						autoCapitalize="characters"
						autoComplete="off"
						spellCheck={false}
						required
						maxLength={32}
					/>
				</label>
				<Button type="submit">Continue</Button>
			</form>
		</IdentityJourneyFrame>
	);
}

export function PoppyConsentPage({
	organizationId,
	token,
}: {
	organizationId: string;
	token: string | null;
}) {
	return (
		<SessionBoundary
			renderLogin={(brokerPrefix) => (
				<BrokerLoginPage brokerPrefix={brokerPrefix} />
			)}
		>
			{token ? (
				<PoppyConsent request={{ organizationId, token }} />
			) : (
				<PoppyDeviceConsent organizationId={organizationId} />
			)}
		</SessionBoundary>
	);
}
