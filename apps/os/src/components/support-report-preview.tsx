import type { SupportReport } from "@tedix/api-contract/schemas/support";
import { absoluteTime } from "@/lib/time";

const fieldLabels = {
	title: "Kurzbeschreibung",
	expected: "Was du erwartet hast",
	actual: "Was passiert ist",
	steps: "Schritte zum Nachstellen",
	impact: "Auswirkungen",
	page: "Betroffene Seite",
	lastError: "Letzte Fehlermeldung",
	observedAt: "Zeitpunkt der Meldung",
	origin: "Woher die Meldung kommt",
	language: "Sprache für die Antwort",
	diagnosticRefs: "Verweise auf weitere Diagnosedaten",
	diagnostics: "Vorübergehende Diagnosedaten",
} satisfies Record<keyof SupportReport, string>;

function PreviewField({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<dt className="type-tedix-label">{label}</dt>
			<dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
				{value || "Keine Angabe"}
			</dd>
		</div>
	);
}

export function SupportReportPreview({ report }: { report: SupportReport }) {
	const exact = (
		<pre className="whitespace-pre-wrap [overflow-wrap:anywhere] type-tedix-body">
			{JSON.stringify(report, null, 2)}
		</pre>
	);
	if (report.language !== "de") return exact;
	const { diagnostics } = report;
	const yesNo = (value: boolean) => (value ? "Ja" : "Nein");
	const values = {
		title: report.title,
		expected: report.expected,
		actual: report.actual,
		steps: report.steps,
		impact: report.impact,
		page: report.page,
		lastError: report.lastError,
		observedAt: absoluteTime(report.observedAt),
		origin: { os: "Tedix-Oberfläche", agent: "Agent", email: "E-Mail" }[
			report.origin
		],
		language: "Deutsch",
		diagnosticRefs: report.diagnosticRefs.join("\n") || "Keine Verweise",
	} satisfies Record<Exclude<keyof SupportReport, "diagnostics">, string>;
	const diagnosticLabels = {
		expiresAt: "Für den Tedix-Support sichtbar bis",
		online: "Mit dem Internet verbunden",
		cookiesEnabled: "Cookies im Browser erlaubt",
		layout: "Fensteransicht",
		failedRequests: "Fehlgeschlagene Anfragen, höchstens 100 erfasst",
	} satisfies Record<keyof NonNullable<SupportReport["diagnostics"]>, string>;
	const diagnosticValues = diagnostics && {
		expiresAt: absoluteTime(diagnostics.expiresAt),
		online: yesNo(diagnostics.online),
		cookiesEnabled: yesNo(diagnostics.cookiesEnabled),
		layout: diagnostics.layout === "compact" ? "Schmal" : "Breit",
		failedRequests: String(diagnostics.failedRequests),
	};
	return (
		<section aria-label="Vorschau des Berichts" className="grid min-w-0 gap-3">
			<h3 className="type-tedix-section">Das wird geteilt</h3>
			<p className="type-tedix-caption">
				Die Vorschau zeigt die Angaben nach dem Entfernen erkannter sensibler
				Daten. Ausgeblendete Stellen sind in eckigen Klammern markiert.
			</p>
			<dl className="grid gap-2 type-tedix-body">
				{Object.entries(values).map(([key, value]) => (
					<PreviewField
						key={key}
						label={fieldLabels[key as keyof typeof values]}
						value={value}
					/>
				))}
				<div>
					<dt className="type-tedix-label">{fieldLabels.diagnostics}</dt>
					<dd>
						{diagnosticValues ? (
							<dl className="grid gap-2 ps-3">
								{Object.entries(diagnosticValues).map(([key, value]) => (
									<PreviewField
										key={key}
										label={
											diagnosticLabels[key as keyof typeof diagnosticLabels]
										}
										value={value}
									/>
								))}
							</dl>
						) : (
							"Keine Diagnosedaten ausgewählt"
						)}
					</dd>
				</div>
			</dl>
			<details open>
				<summary className="cursor-pointer type-tedix-control">
					Exakten Bericht anzeigen (JSON)
				</summary>
				{exact}
			</details>
		</section>
	);
}
