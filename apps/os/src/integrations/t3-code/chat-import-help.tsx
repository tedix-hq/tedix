import { Text } from "@/components/kumo/text";

/** How to save one T3 Code conversation to a file the import dialog reads. */
export function T3ChatImportHelp() {
	return (
		<Text role="caption" tone="secondary">
			For T3 Code, save one conversation on the computer that runs it with{" "}
			<code className="break-words">
				{
					"t3 thread show <thread id> --messages 100000 --json > conversation.json"
				}
			</code>{" "}
			then choose that file. <code>t3 thread list</code> shows the thread IDs.
		</Text>
	);
}
