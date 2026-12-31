import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
import { ListEmpty, ListState } from "@/components/list-state";
import { ProviderHistory } from "@/components/provider-history";
import { useState } from "react";
import { AddProviderMenu } from "./coding-models-setup";
import {
	CodingModelAddDialog,
	useCodingModelAddDialog,
} from "./coding-model-add-dialog";
import { CodingModelsList, linkedProviderDetails } from "./coding-models-list";
import { useCodingModels } from "./use-coding-models";

/**
 * The organization's providers and the models each one offers, for coding
 * and chat. Chat and Clef use only enabled providers and models that are not
 * hidden; Clef reads each model's good-at line. Saves go through the runner
 * policy with its current revision.
 */
export function CodingModelsApp() {
	const addDialog = useCodingModelAddDialog();
	const [details, setDetails] = useState(linkedProviderDetails);
	const { policyQuery, data } = useCodingModels(addDialog.closeTemplate);
	if (!data)
		return (
			<ListState
				query={policyQuery}
				label="providers"
				rowClassName="h-14"
				isEmpty
				empty={
					<ListEmpty
						title={germanCopy(
							"No provider settings yet",
							"Noch keine Anbietereinstellungen",
						)}
						description={germanCopy(
							"This organization has no provider settings to show. Ask an organization owner or admin to add a provider.",
							"Für diese Organisation sind keine Anbieter eingerichtet. Bitte die Administration oder den Eigentümer der Organisation, einen Anbieter hinzuzufügen.",
						)}
					/>
				}
			/>
		);

	const { current, canImport, canEdit, save } = data;
	return (
		<Tabs defaultValue="providers" className="gap-tedix-section">
			<TabsList
				aria-label={germanCopy("Provider settings", "Anbietereinstellungen")}
				variant="line"
			>
				<TabsTrigger value="providers">
					{germanCopy("Providers", "Anbieter")}
				</TabsTrigger>
				<TabsTrigger value="history">
					{germanCopy("History", "Verlauf")}
				</TabsTrigger>
			</TabsList>

			<CodingModelsList
				models={data}
				details={details}
				setDetails={setDetails}
				onReplace={addDialog.replace}
				onAddKey={() => addDialog.setKeyDialog({})}
				toolbar={
					<>
						<Text tone="secondary">
							{germanCopy(
								"When you pick a model, your own key for it is used first. When Tedix picks, it follows the numbers and skips what is off.",
								"Wenn du ein Modell auswählst, verwendet Tedix zuerst deinen eigenen Schlüssel dafür. Wenn Tedix das Modell auswählt, richtet es sich nach den Kennzahlen und überspringt deaktivierte Modelle.",
							)}{" "}
							{current
								? germanCopy(
										`Last changed ${absoluteTime(current.updatedAt)}.`,
										`Zuletzt geändert: ${absoluteTime(current.updatedAt)}.`,
									)
								: ""}
						</Text>
						{canImport && (
							<AddProviderMenu
								busy={save.isPending}
								canEdit={canEdit}
								onKey={() => addDialog.setKeyDialog({})}
								onGateway={() => addDialog.setGatewayDialog({})}
								onImport={() => addDialog.setImporting(true)}
								onTemplate={(kind) => addDialog.setAdding({ open: true, kind })}
							/>
						)}
					</>
				}
			/>
			<TabsContent value="history">
				<ProviderHistory currentRevision={current?.revision ?? 0} />
			</TabsContent>
			<CodingModelAddDialog
				models={data}
				dialogs={addDialog}
				onShowModels={(id) => setDetails({ id, open: true, tab: "models" })}
			/>
		</Tabs>
	);
}
