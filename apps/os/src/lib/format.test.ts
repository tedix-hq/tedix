import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	DEFAULT_BILLING_METERS,
	STORAGE_GB_BYTES,
} from "@tedix/api-contract/utils/billing-meters";
import {
	formatBillingStorage,
	formatCardPresentationDates,
	formatCardTextDates,
	formatCount,
	formatNumber,
	formatPercentPoints,
	formatUsd,
	formatRatioPercent,
	humanize,
	sentenceCase,
	setOsFormattingPreferences,
} from "./format";

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

it.each([1, 2] as const)(
	"formats v%s faces without changing metadata or input",
	(version) => {
		const copy = {
			version,
			title: "Review by 2026-10-20?",
			body: "Saves a task for 2026-10-20.",
			recommendation: "Review because the deadline is 2026-10-20.",
			generatedAt: "2026-10-19T12:00:00Z",
			...(version === 2
				? {
						context: "Due 2026-10-20.",
						stakes: "Expires 2026-10-20.",
						actionLabels: { approve: "Review 2026-10-20" },
					}
				: {}),
		};
		const rendered = formatCardPresentationDates(copy);
		expect(rendered.generatedAt).toBe(copy.generatedAt);
		expect(rendered.title).toBe("Review by Oct 20, 2026?");
		expect(rendered.body).toBe("Saves a task for Oct 20, 2026.");
		expect(rendered.recommendation).toBe(
			"Review because the deadline is Oct 20, 2026.",
		);
		if (rendered.version === 2) {
			expect(rendered.context).toBe("Due Oct 20, 2026.");
			expect(rendered.stakes).toBe("Expires Oct 20, 2026.");
			expect(rendered.actionLabels).toEqual({ approve: "Review Oct 20, 2026" });
		}
		expect(copy.title).toBe("Review by 2026-10-20?");
	},
);

describe("formatCardTextDates", () => {
	it("formats every ISO date while preserving its year and calendar day", () => {
		setOsFormattingPreferences({
			locale: "en-US",
			timezone: "America/Los_Angeles",
		});
		expect(
			formatCardTextDates("Review by 2026-10-20; follow up on 2027-01-02."),
		).toBe("Review by Oct 20, 2026; follow up on Jan 2, 2027.");
	});
	it("uses saved locale and converts instants across midnight", () => {
		setOsFormattingPreferences({
			locale: "de-DE",
			timezone: "America/Los_Angeles",
		});
		expect(formatCardTextDates("Due 2026-10-20T00:30:00Z.")).toBe(
			"Due 19. Okt. 2026, 17:30.",
		);
		setOsFormattingPreferences({ locale: "en-US", timezone: "Europe/Berlin" });
		expect(formatCardTextDates("Due 2026-10-20T00:30:00Z.")).toBe(
			"Due Oct 20, 2026, 2:30 AM.",
		);
	});
	it("leaves invalid dates, unzoned times, URLs and identifiers alone", () => {
		const text =
			"2026-02-30 2026-13-01 2026-10-20T12:00:00 https://example.com/2026-10-20 task_2026-10-20 2026-10-20-extra";
		expect(formatCardTextDates(text)).toBe(text);
	});
	it("is idempotent and accepts leap days", () => {
		const text = formatCardTextDates("Review on 2028-02-29.");
		expect(text).toBe("Review on Feb 29, 2028.");
		expect(formatCardTextDates(text)).toBe(text);
	});
});

describe("formatCount", () => {
	it("thousands-separates large counts", () => {
		expect(formatCount(13490)).toBe("13,490");
		expect(formatCount(999)).toBe("999");
		expect(formatCount(0)).toBe("0");
	});
});

describe("formatRatioPercent", () => {
	it("formats canonical ratios as human percentages", () => {
		expect(formatRatioPercent(0.532258064516129)).toBe("53.2%");
		expect(formatRatioPercent(0.5)).toBe("50%");
		expect(formatRatioPercent(0)).toBe("0%");
		expect(formatRatioPercent(1)).toBe("100%");
	});
});

it("switches between German and US formats and keeps unpriced amounts distinct from zero", () => {
	setOsFormattingPreferences({ locale: "de-DE", timezone: "Europe/Berlin" });
	expect(formatNumber(1234.5)).toBe("1.234,5");
	expect(formatPercentPoints(12.3)).toBe("12,3\u00a0%");
	expect(formatUsd(0.78)).toBe("0,78\u00a0$");
	expect(formatUsd(null)).toBe("—");
	expect(formatUsd(0)).toBe("0,00\u00a0$");

	setOsFormattingPreferences({ locale: "en-US", timezone: "America/New_York" });
	expect(formatNumber(1234.5)).toBe("1,234.5");
	expect(formatPercentPoints(12.3)).toBe("12.3%");
	expect(formatUsd(0.78)).toBe("$0.78");
	expect(formatUsd(0.0009)).toBe("$0.0009");
});

it.each([
	["en-US", "5 GB", "1 GB", "0.5 GB"],
	["de-DE", "5\u00a0GB", "1\u00a0GB", "0,5\u00a0GB"],
])(
	"formats billing storage in decimal gigabytes under %s",
	(locale, base, perAgent, partial) => {
		setOsFormattingPreferences({ locale, timezone: null });
		expect(
			formatBillingStorage(DEFAULT_BILLING_METERS.storage.includedBase),
		).toBe(base);
		expect(
			formatBillingStorage(DEFAULT_BILLING_METERS.storage.includedPerAgent),
		).toBe(perAgent);
		expect(formatBillingStorage(STORAGE_GB_BYTES / 2)).toBe(partial);
	},
);

describe("humanize", () => {
	it("replaces underscores with spaces", () => {
		expect(humanize("requires_approval")).toBe("requires approval");
		expect(humanize("task")).toBe("task");
	});
});

describe("sentenceCase", () => {
	it("sentence-cases humanized statuses", () => {
		expect(sentenceCase("requires_approval")).toBe("Requires approval");
		expect(sentenceCase("in_progress")).toBe("In progress");
		expect(sentenceCase("done")).toBe("Done");
		expect(sentenceCase("")).toBe("");
	});
});
