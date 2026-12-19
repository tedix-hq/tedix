import type { SQL } from "drizzle-orm";

export interface PreflightCheck {
	check: string;
	/** The earlier count this one is compared with, where the Work names one. */
	staleFigure?: number;
	statement: SQL;
}
