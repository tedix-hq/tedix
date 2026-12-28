/**
 * Desktop app sign-in, the confirm step. The desktop app opens the browser at
 * `/auth/desktop/sign-in?key=…` (`src/auth/desktop-sign-in.ts`), which sends a
 * signed-in person here. They do not sign in again: one click on Continue
 * asks for the one-time code, which only the app that made the key can read.
 * Nothing is made when the page loads.
 */

import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { SearchSchemaInput } from "@tanstack/react-router";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import * as z from "zod/mini";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { useOsIdentity } from "@/lib/use-os-identity";
import { isLocalOsHost } from "@/shared/descope-provider";
import { buildBrokerStartPath } from "@/shared/session-status";

const PREPARE_FAILED = "We could not prepare the sign-in. Try again.";

const searchSchema = z.object({
	key: z.catch(z.optional(z.string()), undefined),
	channel: z.catch(z.optional(z.enum(["nightly", "local"])), undefined),
});

async function requestCode(key: string): Promise<string> {
	const response = await fetch("/auth/desktop/sign-in", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ key }),
	});
	const body = asRecord(await response.json().catch(() => null));
	if (response.ok && typeof body?.code === "string") return body.code;
	throw new Error(
		typeof body?.error === "string" ? body.error : PREPARE_FAILED,
	);
}

export const Route = createFileRoute("/_session/_chrome-free/desktop-sign-in")({
	validateSearch: (
		search: { key?: string; channel?: "nightly" | "local" } & SearchSchemaInput,
	) => searchSchema.parse(search),
	component: DesktopSignInPage,
});

function DesktopSignInPage() {
	const { key, channel } = Route.useSearch();
	const protocol = channel ? `tedix-${channel}` : "tedix";
	const identity = useOsIdentity();
	const code = useMutation({ mutationFn: requestCode });
	// The page cannot see the app take the code, so it says what comes next.
	const [opened, setOpened] = useState(false);

	return (
		<main className="flex min-h-dvh items-center justify-center bg-kumo-canvas px-5 py-8">
			<div className="grid w-full max-w-sm justify-items-center gap-4 text-center [overflow-wrap:anywhere]">
				<Text as="h1" role="title" weight="semibold">
					Sign in to the Tedix app
				</Text>
				{!key ? (
					<Text as="p" role="body" tone="secondary">
						This sign-in link is incomplete. Start again from the Tedix app.
					</Text>
				) : isLocalOsHost() ? (
					<Text as="p" role="body" tone="secondary">
						The local workspace has no accounts, so the Tedix app cannot sign in
						through it. Sign in to the app with Tedix Cloud instead.
					</Text>
				) : code.data ? (
					<>
						<Text as="p" role="body" tone="secondary">
							{opened
								? "The Tedix app opens and shows your account. You can then close this tab. If the app did not open, try the button again within two minutes."
								: "Open the app that requested sign-in. This link works once and expires in two minutes."}
						</Text>
						<Button
							className="max-w-full justify-center"
							onClick={() => setOpened(true)}
							render={<a href={`${protocol}://sign-in?code=${code.data}`} />}
						>
							Open the Tedix app
						</Button>
					</>
				) : (
					<>
						<Text as="p" role="body" tone="secondary">
							Sign in to the Tedix app on this computer
							{identity.email ? ` as ${identity.email}` : ""}? Continue only if
							you just chose to sign in from the Tedix app.
						</Text>
						{code.error ? (
							<div role="alert">
								<Text as="p" role="body" tone="error">
									{errorMessage(code.error, PREPARE_FAILED)}
								</Text>
							</div>
						) : null}
						<Button
							className="max-w-full justify-center"
							loading={code.isPending}
							disabled={code.isPending}
							onClick={() => code.mutate(key)}
						>
							Continue
						</Button>
						<Text as="p" role="body" tone="secondary">
							{/* Signs out here, then returns to this page after sign-in. */}
							<Link
								href={buildBrokerStartPath("/auth/session-broker", {
									operation: "logout",
									redirectTo: `/auth/desktop/sign-in?key=${key}${channel ? `&channel=${channel}` : ""}`,
								})}
							>
								Use a different account
							</Link>
						</Text>
					</>
				)}
			</div>
		</main>
	);
}
