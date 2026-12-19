/**
 * OAuth Callback Page
 *
 * Lightweight route that handles the redirect after an OAuth consent flow.
 * Consent normally runs in the popup `startOauthConnect` opens, so the usual
 * path is: post the completion message to the opener, then auto-close. When
 * the browser blocked that popup the connect ran as a top-level navigation
 * instead, and this page returns the person to the page they started from
 * (`CONNECT_RETURN_TO_KEY`), falling back to the OS root.
 *
 * Chrome-free and host-agnostic: it renders on both `os.tedix.dev` and
 * `{slug}.os.tedix.dev`, because the completion postMessage is filtered
 * strictly same-origin by its listener — the callback must land on whatever
 * host initiated the connect (`connections-actions.ts` builds the returnTo
 * from `window.location.origin`).
 */

import type { SearchSchemaInput } from "@tanstack/react-router";
import { createFileRoute } from "@tanstack/react-router";
import { CheckCircle, Warning } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import * as z from "zod/mini";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import {
	redeemConnectionFlow,
	settleOutboundConnection,
	takeConnectionFlow,
} from "@/lib/connections-flow";
import {
	CONNECT_RETURN_TO_KEY,
	CONNECTION_COMPLETE_MESSAGE,
	CONNECTION_FAILED_MESSAGE,
	connectionFailureMessage,
} from "@/lib/connections-messages";

/**
 * The in-app path the connect started from, only ever an absolute same-origin
 * path so a poisoned storage entry cannot become an open redirect.
 */
function takeConnectReturnTo(): string {
	try {
		const stored = window.sessionStorage.getItem(CONNECT_RETURN_TO_KEY);
		window.sessionStorage.removeItem(CONNECT_RETURN_TO_KEY);
		if (stored?.startsWith("/") && !stored.startsWith("//")) return stored;
	} catch {
		// Storage denied; the root is the safe destination.
	}
	return "/";
}

/**
 * `connectError` is an optional provider/Descope callback error. A `.catch`
 * that defaulted
 * `connectError` away would silently disarm the failed-connect guard below,
 * so the catches only fire on non-string values.
 */
const oauthCallbackSearchSchema = z.object({
	connectError: z.catch(z.optional(z.string()), undefined),
	status: z.catch(z.optional(z.string()), undefined),
	reason: z.catch(z.optional(z.string()), undefined),
	provider: z.catch(z.optional(z.string()), undefined),
	// A provider response relayed by the API for this page to finish.
	cimdState: z.catch(z.optional(z.string()), undefined),
	cimdCode: z.catch(z.optional(z.string()), undefined),
	cimdIss: z.catch(z.optional(z.string()), undefined),
	cimdError: z.catch(z.optional(z.string()), undefined),
});

type OauthCallbackSearch = z.infer<typeof oauthCallbackSearchSchema>;

function validateOauthCallbackSearch(
	search: {
		connectError?: string;
		status?: string;
		reason?: string;
		provider?: string;
		cimdState?: string;
		cimdCode?: string;
		cimdIss?: string;
		cimdError?: string;
	} & SearchSchemaInput,
): OauthCallbackSearch {
	return oauthCallbackSearchSchema.parse(search);
}

export const Route = createFileRoute("/_session/_chrome-free/oauth/callback")({
	validateSearch: validateOauthCallbackSearch,
	component: OAuthCallbackPage,
});

function OAuthCallbackPage() {
	const {
		connectError,
		status,
		reason,
		cimdState,
		cimdCode,
		cimdIss,
		cimdError,
	} = Route.useSearch();
	const callbackError =
		connectError ??
		(status !== undefined && status !== "success"
			? (reason ?? "connection_failed")
			: undefined);
	const completionFlow = useRef<
		ReturnType<typeof takeConnectionFlow> | undefined
	>(undefined);

	// One redemption per page, whatever React's effect replay does.
	const redemption = useRef<Promise<string | null> | undefined>(undefined);
	const [redeemError, setRedeemError] = useState<string | undefined>();
	const [redeemed, setRedeemed] = useState(false);
	const failure = callbackError ?? redeemError;

	useEffect(() => {
		const isPopup = window.opener != null;
		completionFlow.current ??= takeConnectionFlow();
		const flow = completionFlow.current;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cancelled = false;

		const notify = (message: Record<string, unknown>) => {
			if (!isPopup) return;
			try {
				window.opener.postMessage(message, window.location.origin);
			} catch {
				// Parent may have been closed or cross-origin
			}
		};

		// Without the staged flow this popup cannot redeem or tell its opener.
		if (isPopup && !flow) {
			setRedeemError("ticket_missing");
			return;
		}
		// The opener correlates on the nonce; the ticket stays in this window.
		const { ticket: _ticket, ...correlation } = flow ?? {};

		if (callbackError) {
			if (flow)
				notify({
					type: CONNECTION_FAILED_MESSAGE,
					...correlation,
					reason: callbackError,
				});
			return;
		}

		// The consent return completes nothing by itself: the staged ticket is
		// redeemed here, over this person's own signed-in session, and only
		// then does the connection count as complete.
		// A relayed provider response is finished first: that is where the
		// grant is stored, and only for the person who started the connection.
		// A connection started outside this browser has no staged ticket, so a
		// finished one is complete without it.
		redemption.current ??= (
			cimdState
				? settleOutboundConnection({
						state: cimdState,
						...(cimdCode ? { code: cimdCode } : {}),
						...(cimdIss ? { iss: cimdIss } : {}),
						...(cimdError ? { error: cimdError } : {}),
					})
				: Promise.resolve(null)
		).then(
			(settleFailure) =>
				settleFailure ??
				(flow
					? redeemConnectionFlow(flow)
					: cimdState
						? null
						: "ticket_missing"),
		);
		void redemption.current.then((reason) => {
			if (cancelled) return;
			if (reason) {
				setRedeemError(reason);
				if (flow)
					notify({ type: CONNECTION_FAILED_MESSAGE, ...correlation, reason });
				return;
			}
			setRedeemed(true);
			if (isPopup) {
				notify({ type: CONNECTION_COMPLETE_MESSAGE, ...correlation });
				// Auto-close after a brief delay so user sees the success state
				timer = setTimeout(() => window.close(), 1500);
				return;
			}
			// Not a popup — the connect ran top-level. Return to the page it
			// started from with a real navigation, which also refetches the
			// connections the completion message would have invalidated.
			const returnTo = takeConnectReturnTo();
			timer = setTimeout(() => {
				window.location.assign(returnTo);
			}, 2000);
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [callbackError, cimdState, cimdCode, cimdIss, cimdError]);

	if (failure) {
		return (
			<main className="flex min-h-dvh items-center justify-center bg-kumo-canvas p-4">
				<div
					role="alert"
					className="w-full max-w-md space-y-3 px-6 text-center"
				>
					<Warning
						className="mx-auto h-12 w-12 text-kumo-warning"
						aria-hidden="true"
					/>
					<Text as="h1" role="title" weight="semibold">
						Not connected
					</Text>
					<Text as="p" role="body" tone="secondary">
						{connectionFailureMessage(failure)}
					</Text>
					<Button
						variant="outline"
						className="mt-1 w-full sm:w-auto"
						render={<a href="/admin/connections" />}
					>
						Return to connections
					</Button>
				</div>
			</main>
		);
	}

	if (!redeemed) {
		return (
			<main className="flex min-h-dvh items-center justify-center bg-kumo-canvas p-4">
				<div
					role="status"
					aria-busy="true"
					className="w-full max-w-md space-y-3 text-center"
				>
					<div className="flex justify-center">
						<Loader size="lg" />
					</div>
					<Text as="h1" role="title" weight="semibold">
						Finishing connection...
					</Text>
					<Text as="p" role="body" tone="secondary">
						Keep this window open until the connection is saved.
					</Text>
				</div>
			</main>
		);
	}

	return (
		<main className="flex min-h-dvh items-center justify-center bg-kumo-canvas p-4">
			<div role="status" className="w-full max-w-md space-y-3 text-center">
				<CheckCircle
					className="mx-auto h-12 w-12 text-kumo-success"
					aria-hidden="true"
				/>
				<Text as="h1" role="title" weight="semibold">
					Connected
				</Text>
				<Text as="p" role="body" tone="secondary">
					Tedix is refreshing the provider status. You can close this window.
				</Text>
			</div>
		</main>
	);
}
