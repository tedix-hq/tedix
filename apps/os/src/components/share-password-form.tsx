import { guestCopy, ShareCopyContext } from "@/components/guest-app-copy";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import type { PasswordGate } from "@/components/share-link-open";
import { ShareRequestError, shareRequest } from "@/lib/share-session-refresh";
import { OrganizationMark } from "@/shared/organization-mark";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { useMemo, useState } from "react";

/** A public link with a password. Nothing names what it holds until it opens. */
export function SharePasswordForm({
	id,
	preview = false,
	organization,
	onOpened,
}: {
	id: string;
	preview?: boolean;
	organization: PasswordGate["organization"];
	onOpened: (sessionToken: string) => void;
}) {
	const copy = useMemo(() => guestCopy(organization), [organization]);
	const { t } = copy;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	return (
		<ShareCopyContext value={{ ...copy, shared: true }}>
			<main
				className={
					preview
						? "grid w-full gap-3"
						: "mx-auto grid min-h-dvh w-full max-w-sm content-center gap-4 p-4"
				}
				data-share-password
			>
				{organization ? (
					<div className="flex min-w-0 items-center gap-2">
						<OrganizationMark
							name={organization.name}
							logoUrl={organization.logoUrl}
						/>
						<Text as="p" role="body" className="m-0 min-w-0 wrap-anywhere">
							{t("share_email_from", { name: organization.name })}
						</Text>
					</div>
				) : null}
				<Text as="h1" role="title">
					{t("share_password_title")}
				</Text>
				<Text as="p" tone="secondary">
					{t("share_password_hint")}
				</Text>
				<form
					className="grid gap-3"
					onSubmit={async (event) => {
						event.preventDefault();
						setBusy(true);
						setError("");
						try {
							const result = asRecord(
								await shareRequest("/api/os-shared/open", {
									id,
									password,
									...(preview ? { preview: true } : {}),
								}),
							);
							if (typeof result?.sessionToken === "string")
								onOpened(result.sessionToken);
							else setError(t("share_password_wrong"));
						} catch (failure) {
							setError(
								t(
									failure instanceof ShareRequestError && failure.status === 429
										? "share_password_limited"
										: "share_password_failed",
								),
							);
						} finally {
							setBusy(false);
						}
					}}
				>
					<Input
						aria-label={t("share_password_field")}
						placeholder={t("share_password_field")}
						type="password"
						autoComplete="off"
						required
						maxLength={128}
						value={password}
						disabled={busy}
						onChange={(event) => setPassword(event.target.value)}
					/>
					{error ? (
						<Text as="p" tone="error" aria-live="polite">
							{error}
						</Text>
					) : null}
					<Button type="submit" disabled={busy}>
						{t("share_password_open")}
					</Button>
				</form>
			</main>
		</ShareCopyContext>
	);
}
