import { PageShell } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Text } from "@/components/kumo/text";
import { TedixBrandLogo } from "@/shared/tedix-brand";

const HIDDEN_WHILE_LOADING = {
	position: "absolute",
	visibility: "hidden",
	pointerEvents: "none",
} as const;

/**
 * One presentation shell for Tedix Identity journeys. The shell is deliberately
 * credential-neutral: OS, CLI, consent, CMS, and Docs continue to establish
 * their own product session or OAuth grant behind their existing boundaries.
 */
export function IdentityJourneyFrame({
	children,
	description,
	error,
	loading = false,
	loadingLabel = "Opening sign-in…",
	loadingProblem,
	status,
	title,
}: {
	children: ReactNode;
	description: string;
	error?: string | null;
	loading?: boolean;
	loadingLabel?: string;
	/** Replaces the placeholder while `children` stay mounted and may still load. */
	loadingProblem?: ReactNode;
	status?: string | null;
	title: string;
}) {
	const above = <TedixBrandLogo />;
	return (
		<>
			{loading ? (
				<main
					className="product-login-page"
					aria-busy={loadingProblem ? undefined : true}
				>
					<PageShell
						width="bleed"
						className="product-login-panel"
						title={title}
						description={description}
						above={above}
					>
						{loadingProblem ?? (
							<>
								<div className="grid gap-3">
									<Skeleton className="h-10 w-full" />
									<Skeleton className="h-10 w-full" />
									<Skeleton className="h-10 w-full" />
								</div>
								<Text role="control" tone="secondary" aria-live="polite">
									{loadingLabel}
								</Text>
							</>
						)}
					</PageShell>
				</main>
			) : null}
			<main
				className="product-login-page"
				aria-hidden={loading || undefined}
				style={loading ? HIDDEN_WHILE_LOADING : undefined}
			>
				<PageShell
					width="bleed"
					className="product-login-panel"
					aria-label={title}
					title={title}
					description={description}
					above={above}
				>
					{children}
					{status ? <p aria-live="polite">{status}</p> : null}
					{error ? <p role="alert">{error}</p> : null}
				</PageShell>
			</main>
		</>
	);
}

/**
 * Shared post-auth continuation for every central sign-in entrypoint. The
 * idempotent preparation call creates a first organization only when needed;
 * returning members pass through the same continuation without being framed
 * as first-time users.
 */
/**
 * Hand a fresh Descope session JWT to a broker/authorize endpoint through a
 * top-level form POST. The credential travels only in the POST body of a
 * document navigation — never in a URL — and the receiving route owns the
 * session from that moment on.
 */
export function postSessionTokenForm(action: string, sessionJwt: string): void {
	const form = document.createElement("form");
	form.method = "POST";
	form.action = action;
	const token = document.createElement("input");
	token.type = "hidden";
	token.name = "session_token";
	token.value = sessionJwt;
	form.append(token);
	document.body.append(form);
	form.submit();
}

export function useIdentityOrganizationContinuation({
	continueJourney,
	errorMessage,
	prepareOrganization = true,
}: {
	continueJourney: (sessionJwt: string) => void;
	errorMessage: string;
	prepareOrganization?: boolean;
}) {
	const inFlight = useRef(false);
	const [preparing, setPreparing] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const continueAfterAuthentication = useCallback(
		(sessionJwt: string) => {
			if (inFlight.current) return;
			inFlight.current = true;
			if (!prepareOrganization) {
				continueJourney(sessionJwt);
				return;
			}
			setPreparing(true);
			setError(null);
			void import("@/lib/api")
				.then(({ prepareFirstOsOrganization }) =>
					prepareFirstOsOrganization(sessionJwt),
				)
				.then(() => continueJourney(sessionJwt))
				.catch(() => {
					inFlight.current = false;
					setPreparing(false);
					setError(errorMessage);
				});
		},
		[continueJourney, errorMessage, prepareOrganization],
	);

	return { continueAfterAuthentication, error, preparing };
}
