import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { errorMessage } from "@/lib/orpc-error";
import type { SupportReport } from "@tedix/api-contract/schemas/support";
import {
	redactSupportReport,
	SUPPORT_DIAGNOSTIC_WINDOW_MS,
	supportPayloadDigest,
} from "@tedix/api-contract/utils/support-report";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
	DialogFooter,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { Link } from "@/components/kumo/link";
import type { HelpPrefill } from "@/components/support-get-help";

/** The help form. Mounted anew each time it opens, so it starts empty. */
export function SupportGetHelpDialog({
	organization,
	prefill,
	open,
	onOpenChange,
	finalFocus,
}: {
	organization: string;
	prefill: HelpPrefill;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	finalFocus: React.ComponentProps<typeof DialogContent>["finalFocus"];
}) {
	const client = useQueryClient();
	const id = useId();
	const [report, setReport] = useState<SupportReport>(() => {
		return {
			title: prefill.title?.slice(0, 200) ?? "",
			expected: prefill.expected?.slice(0, 2000) ?? "",
			actual: prefill.actual?.slice(0, 2000) ?? "",
			steps: "",
			impact: "",
			diagnosticRefs: [],
			page: prefill.page?.slice(0, 500) ?? window.location.pathname,
			lastError: "",
			observedAt: new Date().toISOString(),
			origin: "os",
			language: document.documentElement.lang.startsWith("es") ? "es" : "en",
		};
	});
	const [preview, setPreview] = useState<SupportReport | null>(null);
	const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
	const [approved, setApproved] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [receipt, setReceipt] = useState<{
		ticketId: string;
		statusUrl: string;
	} | null>(null);
	const [key] = useState(() => crypto.randomUUID());
	function update(field: keyof SupportReport, value: string) {
		setReport({ ...report, [field]: value });
		setPreview(null);
		setApproved(false);
	}
	async function send() {
		if (!preview || !approved) return;
		setBusy(true);
		setError("");
		try {
			const { osApi } = await import("@/lib/api");
			const digest = await supportPayloadDigest(preview);
			setReceipt(
				await osApi.support.file({
					idempotencyKey: key,
					report: preview,
					consent: {
						approved: true,
						reference: `OS preview ${preview.observedAt}`,
						payloadDigest: digest,
					},
				}),
			);
		} catch (cause) {
			setError(
				errorMessage(cause, "Could not file the support request. Try again."),
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="xl" finalFocus={finalFocus}>
				<DialogHeader>
					<DialogTitle>Get help</DialogTitle>
					<DialogDescription>
						Share a short report with your organization and Tedix Support.
						Review exactly what is shared before filing.
					</DialogDescription>
				</DialogHeader>
				{receipt ? (
					<Text as="p" role="body" tone="secondary" aria-live="polite">
						Request filed:{" "}
						<Link href={receipt.statusUrl}>{receipt.ticketId}</Link>. Support
						will review it; this receipt is not an answer.
					</Text>
				) : (
					<>
						<p>Organization: {organization}</p>
						<div className="support-report-fields grid gap-4">
							<div className="grid content-start gap-3">
								<div className="grid gap-1">
									<Label htmlFor={`${id}-title`}>Summary</Label>
									<Input
										id={`${id}-title`}
										autoFocus
										value={report.title}
										aria-label="Summary"
										maxLength={200}
										onChange={(e) => update("title", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-expected`}>What did you expect?</Label>
									<Textarea
										id={`${id}-expected`}
										value={report.expected}
										aria-label="What did you expect?"
										maxLength={2000}
										onChange={(e) => update("expected", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-actual`}>What happened?</Label>
									<Textarea
										id={`${id}-actual`}
										value={report.actual}
										aria-label="What happened?"
										maxLength={2000}
										onChange={(e) => update("actual", e.target.value)}
									/>
								</div>
							</div>
							<div className="grid content-start gap-3">
								<div className="grid gap-1">
									<Label htmlFor={`${id}-steps`}>Steps to reproduce</Label>
									<Textarea
										id={`${id}-steps`}
										value={report.steps}
										aria-label="Steps to reproduce"
										maxLength={2000}
										onChange={(e) => update("steps", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-impact`}>Impact</Label>
									<Input
										id={`${id}-impact`}
										value={report.impact}
										aria-label="Impact"
										maxLength={500}
										onChange={(e) => update("impact", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-page`}>Page</Label>
									<Input
										id={`${id}-page`}
										value={report.page}
										aria-label="Page"
										maxLength={500}
										onChange={(e) => update("page", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-lastError`}>
										Last error, if known
									</Label>
									<Input
										id={`${id}-lastError`}
										value={report.lastError}
										aria-label="Last error, if known"
										maxLength={500}
										onChange={(e) => update("lastError", e.target.value)}
									/>
								</div>
							</div>
						</div>
						<Checkbox
							label="Let Tedix Support view a diagnostic snapshot for 72 hours"
							checked={includeDiagnostics}
							disabled={busy}
							onCheckedChange={(value) => {
								setIncludeDiagnostics(value === true);
								setApproved(false);
								setPreview(null);
							}}
						/>
						<Text role="caption" tone="secondary">
							The snapshot shows online status, whether cookies are enabled,
							window layout and the number of failed requests. It stays out of
							Work history. No messages, cookies or logs are included.
						</Text>
						{preview ? (
							<>
								<pre className="whitespace-pre-wrap break-words type-tedix-body">
									{JSON.stringify(preview, null, 2)}
								</pre>
								<Checkbox
									label="I approve sharing this exact report with my organization and Tedix Support"
									checked={approved}
									onCheckedChange={(value) => setApproved(value === true)}
								/>
							</>
						) : null}
						{error ? (
							<Alert variant="destructive">
								<AlertDescription>{error}</AlertDescription>
							</Alert>
						) : null}
						<DialogFooter className="max-sm:flex-col max-sm:items-stretch sm:justify-between">
							<p className="text-kumo-subtle type-tedix-caption">
								Leave out private messages, customer data and credentials.
							</p>
							<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
								<Button
									variant="secondary"
									onClick={() => {
										try {
											setApproved(false);
											setPreview(
												redactSupportReport({
													...report,
													diagnostics: includeDiagnostics
														? {
																expiresAt: new Date(
																	Date.now() + SUPPORT_DIAGNOSTIC_WINDOW_MS,
																).toISOString(),
																online: navigator.onLine,
																cookiesEnabled: navigator.cookieEnabled,
																layout:
																	window.innerWidth < 640 ? "compact" : "wide",
																failedRequests: Math.min(
																	100,
																	client
																		.getQueryCache()
																		.getAll()
																		.filter((q) => q.state.status === "error")
																		.length,
																),
															}
														: undefined,
												}),
											);
											setError("");
										} catch {
											setError(
												"Add a summary, expected behavior and actual behavior before previewing.",
											);
										}
									}}
								>
									Preview report
								</Button>
								<Button
									disabled={!approved || !preview || busy}
									onClick={() => void send()}
								>
									{busy ? "Filing…" : "File support request"}
								</Button>
							</div>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
