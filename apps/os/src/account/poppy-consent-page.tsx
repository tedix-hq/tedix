import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PoppyRequestSummarySchema } from "@tedix/api-contract/schemas/poppy-agent";
import { useContext, useEffect, useState } from "react";
import { BrokerLoginPage } from "@/account/account-login";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { SessionBoundary } from "@/components/session-boundary";
import { osApi, OS_API_REQUEST_TIMEOUT_MS } from "@/lib/api";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { osQuery } from "@/lib/os-query-options";
import {
	type BrokerPrefix,
	isDescopeFlowContinuation,
} from "@/shared/session-status";

type ConsentRequest = { organizationId: string } & (
	| { token: string }
	| { userCode: string }
);

/** Keeps the typed code while signing in leaves this page and comes back. */
const DEVICE_CODE_KEY = "tedix-poppy-device-code";

/**
 * Who is asking, read before anyone is signed in. The API answers from the
 * sealed request; null means the request has expired or never existed.
 */
const requestSummaryQuery = createTanstackQueryUtils(
	async (request: ConsentRequest) => {
		const response = await fetch(
			`${__API_URL__}/poppy/issuer/${encodeURIComponent(request.organizationId)}/request`,
			{
				method: "POST",
				credentials: "omit",
				body: new URLSearchParams(
					"token" in request
						? { request: request.token }
						: { user_code: request.userCode },
				),
				signal: AbortSignal.timeout(OS_API_REQUEST_TIMEOUT_MS),
			},
		);
		if (response.status === 404) return null;
		if (!response.ok) throw new Error("Could not read the sign-in request");
		return PoppyRequestSummarySchema.parse(await response.json());
	},
	{ path: ["poppy-consent", "request-summary"] },
);

function connectTitle(agent: string, organization: string) {
	return `${agent} wants to connect to your ${organization} account`;
}

function ChangeCodeButton({ onClick }: { onClick: () => void }) {
	return (
		<Button type="button" variant="outline" onClick={onClick}>
			Enter a different code
		</Button>
	);
}

function PoppySignIn({
	brokerPrefix,
	request,
	changeCode,
}: {
	brokerPrefix: BrokerPrefix;
	request: ConsentRequest | null;
	changeCode?: () => void;
}) {
	const summary = useQuery({
		...requestSummaryQuery.queryOptions({ input: request! }),
		enabled: request !== null,
		retry: 1,
		staleTime: Infinity,
	});
	// An emailed sign-in link must open the sign-in form at once: its one-time
	// token is lost otherwise.
	const agent = summary.data;
	if (!agent && !isDescopeFlowContinuation(window.location.href)) {
		return (
			<IdentityJourneyFrame
				title={
					summary.isPending
						? "Checking the agent"
						: "This request is unavailable"
				}
				loading={summary.isPending}
				description={
					summary.isPending
						? "Checking who requested access to your account."
						: summary.isError
							? "We couldn't check who requested access. Try again."
							: changeCode
								? "Check the code on your device, or ask your agent for a new one."
								: "It has expired or changed. Open a fresh request from your agent."
				}
			>
				{summary.isError && (
					<Button type="button" onClick={() => void summary.refetch()}>
						Try again
					</Button>
				)}
				{changeCode && <ChangeCodeButton onClick={changeCode} />}
			</IdentityJourneyFrame>
		);
	}
	return (
		<BrokerLoginPage
			brokerPrefix={brokerPrefix}
			title={
				agent
					? connectTitle(agent.clientName, agent.organization)
					: "A personal agent wants to connect to your account"
			}
			description={
				agent
					? `Sign in only if you just asked ${agent.clientName} (${agent.clientDomain}) to do this.`
					: "Sign in only if you just asked your own agent to do this."
			}
		/>
	);
}

function PoppyConsent({
	request,
	changeCode,
}: {
	request: ConsentRequest;
	changeCode?: () => void;
}) {
	const identity = useContext(OsIdentityContext);
	const [leftOut, setLeftOut] = useState<readonly string[]>([]);
	useEffect(() => window.sessionStorage.removeItem(DEVICE_CODE_KEY), []);
	const preview = useQuery({
		...osQuery.poppyAgent.previewConsent.queryOptions({ input: request }),
		retry: false,
		refetchOnWindowFocus: false,
	});
	const decision = useMutation({
		mutationFn: (input: { token: string; approvedScopes: string[] }) =>
			osApi.poppyAgent.decideConsent({
				organizationId: request.organizationId,
				...input,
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
					decision.variables.approvedScopes.length > 0
						? "Agent access approved"
						: "Agent access declined"
				}
				description="You can return to your device."
				children={null}
			/>
		);
	}
	const approvedScopes = (consent?.scopes ?? [])
		.map(({ name }) => name)
		.filter((name) => !leftOut.includes(name));
	return (
		<IdentityJourneyFrame
			title={
				consent
					? connectTitle(consent.clientName, consent.organization)
					: "Approve agent access"
			}
			description={
				consent
					? `Continue only if you just asked ${consent.clientName} to do this.`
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
					<Text role="body" className="wrap-anywhere">
						The agent is run from <strong>{consent.clientDomain}</strong>. It
						chose its own name, so check that you know this address.
					</Text>
					<Text role="label" tone="secondary" className="break-all">
						Agent ID: {consent.clientId}
					</Text>
					{identity?.email && (
						<Text role="body" className="wrap-anywhere">
							You are signed in as {identity.email}.
						</Text>
					)}
					<fieldset className="grid min-w-0 gap-2" disabled={decisionDisabled}>
						<legend className="pb-2">
							<Text as="span" role="body" weight="semibold">
								Choose what it can do
							</Text>
						</legend>
						<Surface className="divide-y divide-kumo-line">
							{consent.scopes.map(({ name, description, hints }) => (
								<div key={name} className="grid gap-2 px-3 py-3">
									<Checkbox
										label={description}
										checked={!leftOut.includes(name)}
										disabled={decisionDisabled}
										aria-describedby={`poppy-scope-${name}`}
										onCheckedChange={(checked) =>
											setLeftOut((current) =>
												checked
													? current.filter((scope) => scope !== name)
													: [...current, name],
											)
										}
									/>
									<div
										id={`poppy-scope-${name}`}
										className="flex flex-wrap gap-1.5 pl-6 empty:hidden"
									>
										{hints?.irreversible && (
											<Badge variant="warning">Can't be undone</Badge>
										)}
										{hints?.personalData && (
											<Badge variant="secondary">Personal data</Badge>
										)}
										{!hints && (
											<Text as="span" role="label" tone="secondary">
												{consent.organization} has not said whether this can be
												undone or involves personal data.
											</Text>
										)}
									</div>
								</div>
							))}
						</Surface>
					</fieldset>
					<Text role="body">
						Access lasts up to {consent.accessDays} days. After that, the agent
						has to ask you again.
					</Text>
					{approvedScopes.length === 0 && (
						<Text role="body" aria-live="polite">
							Nothing is selected. Decline to give the agent no access.
						</Text>
					)}
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							disabled={decisionDisabled || approvedScopes.length === 0}
							onClick={() =>
								decision.mutate({
									token: consent.decisionToken,
									approvedScopes,
								})
							}
						>
							{approvedScopes.length < consent.scopes.length
								? "Approve selected"
								: "Approve"}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={decisionDisabled}
							onClick={() =>
								decision.mutate({
									token: consent.decisionToken,
									approvedScopes: [],
								})
							}
						>
							Decline
						</Button>
					</div>
				</>
			)}
			{changeCode && !decision.isPending && !decision.isSuccess && (
				<ChangeCodeButton onClick={changeCode} />
			)}
		</IdentityJourneyFrame>
	);
}

function PoppyDeviceCode({ onSubmit }: { onSubmit: (code: string) => void }) {
	const [code, setCode] = useState("");
	return (
		<IdentityJourneyFrame
			title="Connect your device"
			description="Enter the code shown by your personal agent."
		>
			<form
				className="space-y-4"
				onSubmit={(event) => {
					event.preventDefault();
					onSubmit(code);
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
	const [userCode, setUserCode] = useState(() =>
		token ? null : window.sessionStorage.getItem(DEVICE_CODE_KEY),
	);
	const request = token
		? { organizationId, token }
		: userCode
			? { organizationId, userCode }
			: null;
	const deviceCodeForm = (
		<PoppyDeviceCode
			onSubmit={(code) => {
				window.sessionStorage.setItem(DEVICE_CODE_KEY, code);
				setUserCode(code);
			}}
		/>
	);
	// The code comes before the sign-in, so the sign-in page can name the agent.
	// An emailed sign-in link opened in a new tab has no code yet; it finishes
	// the sign-in first and asks for the code afterwards.
	if (!request && !isDescopeFlowContinuation(window.location.href))
		return deviceCodeForm;
	const changeCode = token
		? undefined
		: () => {
				window.sessionStorage.removeItem(DEVICE_CODE_KEY);
				setUserCode(null);
			};
	return (
		<SessionBoundary
			ownLogin
			renderLogin={(brokerPrefix) => (
				<PoppySignIn
					brokerPrefix={brokerPrefix}
					request={request}
					changeCode={changeCode}
				/>
			)}
		>
			{request ? (
				<PoppyConsent request={request} changeCode={changeCode} />
			) : (
				deviceCodeForm
			)}
		</SessionBoundary>
	);
}
