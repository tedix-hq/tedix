import { asRecord } from "@tedix/api-contract/utils/is-record";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import type { EmailGate } from "@/components/share-link-open";
import { storeShareLinkSession } from "@/lib/share-link-session";
import { shareRequest } from "@/lib/share-session-refresh";
import { OrganizationMark } from "@/shared/organization-mark";
import { lazy, Suspense, useState } from "react";

// Only a signed-in member of the organization can ask.
const AskForAccess = lazy(() =>
	import("@/components/ask-for-access").then((module) => ({
		default: module.AskForAccess,
	})),
);

export function ShareEmailForm({
	id,
	mayAsk,
	organization,
	onVerified,
}: {
	id: string;
	mayAsk: boolean;
	/** Whose link it is; the shared item stays unnamed until the code is checked. */
	organization: EmailGate["organization"];
	onVerified: () => void;
}) {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [sent, setSent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const sendCode = async () => {
		setBusy(true);
		setError("");
		try {
			await shareRequest("/api/os-shared/email/request", { id, email });
			setSent(true);
		} catch {
			setError("Couldn't request a code. Please try again.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-sm content-center gap-4 p-4">
			{organization ? (
				<div
					className="flex min-w-0 items-center gap-2"
					data-share-email-organization
				>
					<OrganizationMark
						name={organization.name}
						logoUrl={organization.logoUrl}
					/>
					<Text as="p" role="body" className="m-0 min-w-0 wrap-anywhere">
						Private link from {organization.name}
					</Text>
				</div>
			) : null}
			{mayAsk ? (
				<section className="grid gap-3" aria-label="Ask for access">
					<Text as="h1" role="title">
						You are not invited yet
					</Text>
					<Text as="p" tone="secondary">
						Only invited people can open this. Ask the owner to add you.
					</Text>
					<Suspense fallback={null}>
						<AskForAccess target={{ publicId: id }} />
					</Suspense>
				</section>
			) : null}
			<Text as={mayAsk ? "h2" : "h1"} role={mayAsk ? "section" : "title"}>
				{mayAsk ? "Invited with another email?" : "Enter your email"}
			</Text>
			<Text as="p" tone="secondary">
				Use the address you were invited with. We send it a code that opens the
				link. You don’t need a Tedix account.
			</Text>
			<Text as="p" role="label" tone="secondary">
				{organization ? organization.name : "The person who invited you"} can
				see your email address and when you open the link.
			</Text>
			<form
				className="grid gap-3"
				onSubmit={async (event) => {
					event.preventDefault();
					if (!sent) {
						await sendCode();
						return;
					}
					setBusy(true);
					setError("");
					try {
						const result = asRecord(
							await shareRequest("/api/os-shared/email/verify", {
								id,
								email,
								code,
							}),
						);
						if (typeof result?.sessionToken !== "string") {
							setError(
								"Code invalid or expired. Check the code or request a new one.",
							);
							return;
						}
						storeShareLinkSession(id, result.sessionToken);
						onVerified();
					} catch {
						setError(
							"Code invalid or expired. Check the code or request a new one.",
						);
					} finally {
						setBusy(false);
					}
				}}
			>
				<Input
					aria-label="Email"
					placeholder="name@company.com"
					type="email"
					autoComplete="email"
					required
					maxLength={254}
					value={email}
					disabled={busy}
					onChange={(event) => {
						setEmail(event.target.value);
						setSent(false);
						setCode("");
					}}
				/>
				{sent ? (
					<>
						<Text as="p" role="body" aria-live="polite">
							If {email} is invited, a 6-digit code is on its way. It works for
							10 minutes. Nothing there? Check spam, or ask the person who sent
							you the link which address they invited.
						</Text>
						<Input
							aria-label="6-digit code"
							placeholder="6-digit code"
							inputMode="numeric"
							autoComplete="one-time-code"
							pattern="[0-9]{6}"
							maxLength={6}
							required
							value={code}
							onChange={(event) => setCode(event.target.value)}
						/>
					</>
				) : null}
				{error ? (
					<Text as="p" tone="error" aria-live="polite">
						{error}
					</Text>
				) : null}
				<Button
					type="submit"
					variant={mayAsk && !sent ? "outline" : "default"}
					disabled={busy}
				>
					{sent ? "Open shared link" : "Send code"}
				</Button>
				{sent ? (
					<Button
						type="button"
						variant="ghost"
						disabled={busy}
						onClick={() => void sendCode()}
					>
						Send another code
					</Button>
				) : null}
			</form>
		</main>
	);
}
