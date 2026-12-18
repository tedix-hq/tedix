import { beforeEach, expect, it, vi } from "vite-plus/test";

const firstViewPrefix = "tedix:card-first-view:";
const detailsPrefix = "tedix:card-details:";

beforeEach(() => {
	localStorage.clear();
	vi.resetModules();
});

it("caps persisted first views and details together without evicting unrelated storage", async () => {
	localStorage.setItem("unrelated", "keep");
	localStorage.setItem(`${detailsPrefix}legacy`, "opened");
	for (let index = 5_000; index >= 1; index--)
		localStorage.setItem(`${firstViewPrefix}card-${index}`, String(index));

	const views = await import("./card-first-view");
	expect(views.cardDetailsOpened("legacy")).toBe(true);
	views.cardFirstView("card-5000", 6_000);
	expect(localStorage.length - 1).toBe(5_000);
	expect(localStorage.getItem(`${detailsPrefix}legacy`)).toBeNull();

	views.cardFirstView("new", 6_000);
	views.markCardDetails("new");
	expect(localStorage.length - 1).toBe(5_000);
	expect(localStorage.getItem(`${firstViewPrefix}card-1`)).toBeNull();
	expect(localStorage.getItem(`${firstViewPrefix}card-2`)).toBeNull();
	expect(localStorage.getItem("unrelated")).toBe("keep");

	vi.resetModules();
	const reloaded = await import("./card-first-view");
	expect(reloaded.readCardFirstView("new", 6_001)).toBe(6_000);
	expect(reloaded.cardDetailsOpened("new")).toBe(true);
});

it("does not write again when the first view and details are already recorded", async () => {
	const { cardFirstView, markCardDetails } = await import("./card-first-view");
	cardFirstView("card", 10);
	markCardDetails("card");

	const setItem = vi.spyOn(Storage.prototype, "setItem");
	try {
		expect(cardFirstView("card", 20)).toBe(10);
		markCardDetails("card");
		expect(setItem).not.toHaveBeenCalled();
	} finally {
		setItem.mockRestore();
	}
});
