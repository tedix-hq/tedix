import { expect, it } from "vite-plus/test";
import { filterRowsByDateWindow } from "./catalog-sheet-query";

it("keeps only the current calendar month's rows, including its last day", () => {
	const rows = ["2024-01-31", "2024-02-01", "2024-02-29", "2024-03-01"].map(
		(day) => ({ Date: day }),
	);
	expect(
		filterRowsByDateWindow(rows, "Date", "this_month", Date.UTC(2024, 1, 1)),
	).toEqual(rows.slice(1, 3));
});
