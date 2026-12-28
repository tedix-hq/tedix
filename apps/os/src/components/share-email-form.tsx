import { asRecord } from "@tedix/api-contract/utils/is-record";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import type { OpenedShare } from "@/components/share-link-open";
import { storeShareLinkSession } from "@/lib/share-link-session";
import { shareRequest } from "@/lib/share-session-refresh";
import { useState } from "react";

export function ShareEmailForm({
	id,
	onVerified,
}: {
	id: string;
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
			<Text as="h1" role="title">
				Enter your email
			</Text>
			<Text as="p" tone="secondary">
				Open this invitation with an email code. You need no Tedix account.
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
							If this email is invited, we sent a code
						</Text>
						<Input
							aria-label="6-digit code"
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
				<Button type="submit" disabled={busy}>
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
