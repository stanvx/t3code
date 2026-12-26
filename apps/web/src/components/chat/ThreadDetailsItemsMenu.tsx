import { useAtomValue } from "@effect/atom-react";
import type { GlobalOrchestratorConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useMessages } from "gt-react";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "../ui/menu";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { globalOrchestratorEnvironment } from "../../state/globalOrchestrator";

const NO_CONFIG = Atom.make<GlobalOrchestratorConfig | null>(null);

/** The items this client can show: Coordinator only while Labs → Coordinator is on. */
export function useOfferedThreadDetailsItems() {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(
    environmentId === null ? NO_CONFIG : globalOrchestratorEnvironment.configAtom(environmentId),
  );
  return config?.enabled === true
    ? THREAD_DETAILS_ITEMS
    : THREAD_DETAILS_ITEMS.filter((item) => item.id !== "coordinator");
}

/** Menu body that shows and hides thread details items. The card's context menu and Settings share it. */
export function ThreadDetailsItemsMenuItems() {
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const m = useMessages();
  const items = useOfferedThreadDetailsItems();
  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>
          <T>Show in thread details</T>
        </MenuGroupLabel>
        {items.map((item) => (
          <MenuCheckboxItem
            key={item.id}
            checked={visibility[item.id]}
            onCheckedChange={(checked) =>
              updateClientSettings({
                threadDetailsItems: setThreadDetailsItem(getClientSettings(), item, checked),
              })
            }
          >
            {m(item.label)}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem
        disabled={
          isDefaultThreadDetailsVisibility(visibility) && isDefaultThreadDetailsOrder(order)
        }
        onClick={() => updateClientSettings(RESET_THREAD_DETAILS_ITEMS)}
      >
        <T>Reset to default</T>
      </MenuItem>
    </>
  );
}
