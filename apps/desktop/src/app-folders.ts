import { join } from "node:path";

/**
 * The app keeps everything in one folder: `~/Library/Application Support/Tedix`,
 * with its logs in `logs/` there. A copy run from source uses `dev/` inside it.
 */
export const userDataFolder = ({
	appData,
	packaged,
}: {
	/** `~/Library/Application Support`. */
	appData: string;
	packaged: boolean;
}) => (packaged ? join(appData, "Tedix") : join(appData, "Tedix", "dev"));
