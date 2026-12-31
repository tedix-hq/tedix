import { guestCopy, ShareCopyContext } from "@/components/guest-app-copy";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import type { EmailGate } from "@/components/share-link-open";
import { shareRequest } from "@/lib/share-session-refresh";
import { OrganizationMark } from "@/shared/organization-mark";
import { lazy, Suspense, useMemo, useState } from "react";

// Only a signed-in member of the organization can ask.
const AskForAccess = lazy(() =>
	import("@/components/ask-for-access").then((module) => ({
		default: module.AskForAccess,
	})),
);

export function ShareEmailForm({
	id,
	mayAsk,
	sampleEmail = false,
	preview = false,
	organization,
	onVerified,
}: {
	id: string;
	mayAsk: boolean;
	sampleEmail?: boolean;
	preview?: boolean;
	/** Whose link it is; the shared item stays unnamed until the code is checked. */
	organization: EmailGate["organization"];
	onVerified: (sessionToken: string) => void;
}) {
	const copy = useMemo(() => guestCopy(organization), [organization]);
	const { t } = copy;
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [sent, setSent] = useState(false);
	const [sampleCode, setSampleCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const request = { id, email, ...(preview ? { preview: true } : {}) };
	const sendCode = async () => {
		setBusy(true);
		setError("");
		try {
			const result = await shareRequest(
				"/api/os-shared/email/request",
				request,
			);
			if (sampleEmail) {
				const delivered = asRecord(result)?.sampleCode;
				if (typeof delivered !== "string")
					throw new Error("Missing sample code");
				setSampleCode(delivered);
			}
			setSent(true);
		} catch {
			setError(t("share_email_request_failed"));
		} finally {
			setBusy(false);
		}
	};
	return (
		<ShareCopyContext value={{ ...copy, shared: true }}>
			<main
				className={
					preview
						? "grid w-full gap-3"
						: "mx-auto grid min-h-dvh w-full max-w-sm content-center gap-4 p-4"
				}
			>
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
							{t("share_email_from", { name: organization.name })}
						</Text>
					</div>
				) : null}
				{mayAsk ? (
					<section
						className="grid gap-3"
						aria-label={t("share_email_ask_region")}
					>
						<Text as="h1" role="title">
							{t("share_email_not_invited")}
						</Text>
						<Text as="p" tone="secondary">
							{t("share_email_invited_only")}
						</Text>
						<Suspense fallback={null}>
							<AskForAccess target={{ publicId: id }} />
						</Suspense>
					</section>
				) : null}
				<Text as={mayAsk ? "h2" : "h1"} role={mayAsk ? "section" : "title"}>
					{t(mayAsk ? "share_email_other" : "share_email_title")}
				</Text>
				<Text as="p" tone="secondary">
					{sampleEmail && preview
						? "Enter an invited fictional email address to preview as that guest. The code appears here; no email is sent."
						: sampleEmail
							? "Sample data: enter a fictional email address. The code appears here; no email is sent."
							: t("share_email_hint")}
				</Text>
				{!sampleEmail && (
					<Text as="p" role="label" tone="secondary">
						{t("share_email_privacy", {
							name: organization?.name ?? t("share_email_inviter"),
						})}
					</Text>
				)}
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
									...request,
									code,
								}),
							);
							if (typeof result?.sessionToken !== "string") {
								setError(t("share_email_code_invalid"));
								return;
							}
							onVerified(result.sessionToken);
						} catch {
							setError(t("share_email_code_invalid"));
						} finally {
							setBusy(false);
						}
					}}
				>
					<Input
						aria-label={t("share_email_field")}
						placeholder={t("share_email_placeholder")}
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
								{sampleEmail
									? `Sample code: ${sampleCode}`
									: t("share_email_sent", { email })}
							</Text>
							<Input
								aria-label={t("share_email_code")}
								placeholder={t("share_email_code")}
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
						{sampleEmail && !sent
							? "Show sample code"
							: t(sent ? "share_email_open" : "share_email_send")}
					</Button>
					{sent ? (
						<Button
							type="button"
							variant="ghost"
							disabled={busy}
							onClick={() => void sendCode()}
						>
							{sampleEmail ? "Show a new code" : t("share_email_resend")}
						</Button>
					) : null}
				</form>
			</main>
		</ShareCopyContext>
	);
}
