import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { errorMessage } from "@/lib/orpc-error";
import type {
	SupportReceipt,
	SupportReport,
} from "@tedix/api-contract/schemas/support";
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
import { SupportReportPreview } from "@/components/support-report-preview";
import { supportStatusLabel } from "@/lib/support-copy";
import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";
import { readOsLocale } from "@/shared/os-locale";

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
			language: isGermanOsLocale()
				? "de"
				: readOsLocale().split("-")[0] === "es"
					? "es"
					: "en",
		};
	});
	const [preview, setPreview] = useState<SupportReport | null>(null);
	const previewRegion = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (preview) previewRegion.current?.focus();
	}, [preview]);
	const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
	const [approved, setApproved] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [receipt, setReceipt] = useState<SupportReceipt | null>(null);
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
				errorMessage(
					cause,
					germanCopy(
						"Could not file the support request. Try again.",
						"Die Anfrage konnte nicht gesendet werden. Versuche es erneut.",
					),
				),
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="xl" finalFocus={finalFocus}>
				<DialogHeader>
					<DialogTitle>{germanCopy("Get help", "Hilfe")}</DialogTitle>
					<DialogDescription>
						{germanCopy(
							"Share a short report with your organization and Tedix Support. Review exactly what is shared before filing.",
							"Beschreibe das Problem für deine Organisation und den Tedix-Support. Prüfe vor dem Senden in der Vorschau, welche Angaben du teilst.",
						)}
					</DialogDescription>
				</DialogHeader>
				{receipt ? (
					<Text as="p" role="body" tone="secondary" aria-live="polite">
						{germanCopy("Request filed:", "Anfrage gesendet:")}{" "}
						{supportStatusLabel(receipt.status)}.{" "}
						<Link href={receipt.statusUrl}>
							{germanCopy("Open request", "Anfrage öffnen")}
						</Link>
						.{" "}
						{germanCopy(
							"Support will review it; this receipt is not an answer.",
							"Der Support prüft deine Anfrage. Du erhältst die Antwort später.",
						)}
					</Text>
				) : (
					<>
						<p>
							{germanCopy("Organization:", "Organisation:")} {organization}
						</p>
						<div className="support-report-fields grid gap-4">
							<div className="grid content-start gap-3">
								<div className="grid gap-1">
									<Label htmlFor={`${id}-title`}>
										<span id={`${id}-title-label`}>
											{germanCopy("Summary", "Kurzbeschreibung")}
										</span>
									</Label>
									<Input
										id={`${id}-title`}
										aria-labelledby={`${id}-title-label`}
										autoFocus
										value={report.title}
										maxLength={200}
										onChange={(e) => update("title", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-expected`}>
										<span id={`${id}-expected-label`}>
											{germanCopy(
												"What did you expect?",
												"Was hast du erwartet?",
											)}
										</span>
									</Label>
									<Textarea
										id={`${id}-expected`}
										aria-labelledby={`${id}-expected-label`}
										value={report.expected}
										maxLength={2000}
										onChange={(e) => update("expected", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-actual`}>
										<span id={`${id}-actual-label`}>
											{germanCopy("What happened?", "Was ist passiert?")}
										</span>
									</Label>
									<Textarea
										id={`${id}-actual`}
										aria-labelledby={`${id}-actual-label`}
										value={report.actual}
										maxLength={2000}
										onChange={(e) => update("actual", e.target.value)}
									/>
								</div>
							</div>
							<div className="grid content-start gap-3">
								<div className="grid gap-1">
									<Label htmlFor={`${id}-steps`}>
										<span id={`${id}-steps-label`}>
											{germanCopy(
												"Steps to reproduce",
												"Wie lässt sich das Problem nachstellen?",
											)}
										</span>
									</Label>
									<Textarea
										id={`${id}-steps`}
										aria-labelledby={`${id}-steps-label`}
										value={report.steps}
										maxLength={2000}
										onChange={(e) => update("steps", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-impact`}>
										<span id={`${id}-impact-label`}>
											{germanCopy("Impact", "Auswirkungen")}
										</span>
									</Label>
									<Input
										id={`${id}-impact`}
										aria-labelledby={`${id}-impact-label`}
										value={report.impact}
										maxLength={500}
										onChange={(e) => update("impact", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-page`}>
										<span id={`${id}-page-label`}>
											{germanCopy("Page", "Seite")}
										</span>
									</Label>
									<Input
										id={`${id}-page`}
										aria-labelledby={`${id}-page-label`}
										value={report.page}
										maxLength={500}
										onChange={(e) => update("page", e.target.value)}
									/>
								</div>
								<div className="grid gap-1">
									<Label htmlFor={`${id}-lastError`}>
										<span id={`${id}-lastError-label`}>
											{germanCopy(
												"Last error, if known",
												"Letzte Fehlermeldung, falls bekannt",
											)}
										</span>
									</Label>
									<Input
										id={`${id}-lastError`}
										aria-labelledby={`${id}-lastError-label`}
										value={report.lastError}
										maxLength={500}
										onChange={(e) => update("lastError", e.target.value)}
									/>
								</div>
							</div>
						</div>
						<Checkbox
							label={germanCopy(
								"Let Tedix Support view a diagnostic snapshot for 72 hours",
								"Dem Tedix-Support 72 Stunden lang Einblick in die Diagnosedaten geben",
							)}
							checked={includeDiagnostics}
							disabled={busy}
							onCheckedChange={(value) => {
								setIncludeDiagnostics(value === true);
								setApproved(false);
								setPreview(null);
							}}
						/>
						<Text role="caption" tone="secondary">
							{germanCopy(
								"The snapshot shows online status, whether cookies are enabled, window layout and the number of failed requests. It stays out of Work history. No messages, cookies or logs are included.",
								"Die Diagnose zeigt, ob du online bist und Cookies aktiviert hast, wie das Fenster aufgeteilt ist und wie viele Anfragen fehlgeschlagen sind. Sie erscheint nicht im Aufgabenverlauf und enthält keine Nachrichten, Cookies oder Protokolle.",
							)}
						</Text>
						{preview ? (
							<>
								<div ref={previewRegion} tabIndex={-1} className="min-w-0">
									<SupportReportPreview report={preview} />
								</div>
								<Checkbox
									label={germanCopy(
										"I approve sharing this exact report with my organization and Tedix Support",
										"Ich stimme zu, genau diesen Bericht mit meiner Organisation und dem Tedix-Support zu teilen.",
									)}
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
								{germanCopy(
									"Leave out private messages, customer data and credentials.",
									"Lass private Nachrichten, Kundendaten und Zugangsdaten weg.",
								)}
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
												germanCopy(
													"Add a summary, expected behavior and actual behavior before previewing.",
													"Fülle für die Vorschau die ersten drei Felder aus: Kurzbeschreibung, was du erwartet hast und was passiert ist.",
												),
											);
										}
									}}
								>
									{germanCopy("Preview report", "Vorschau")}
								</Button>
								<Button
									disabled={!approved || !preview || busy}
									onClick={() => void send()}
								>
									{busy
										? germanCopy("Filing…", "Wird gesendet …")
										: germanCopy("File support request", "Anfrage senden")}
								</Button>
							</div>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
