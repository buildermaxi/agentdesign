import { type Routing, type ToolNeed, TOOLS, type TransactionMode } from "../tools.ts";

/** What the registry says of a tool besides its schema and its words: what a host must keep. */
export type InventoryEntry = {
  name: string;
  /** The services it is served with, and never without. */
  needs: ToolNeed[];
  routing: Routing;
  transaction: TransactionMode;
  readOnly: boolean;
  /** Whether a caller who may only read is served it. */
  forReaders: boolean;
};

/** Every tool of the registry, in the order `tools/list` gives them. */
export function toolInventory(): InventoryEntry[] {
  return TOOLS.map(({ name, needs, routing, transaction, annotations, forReaders }) => ({
    name,
    needs: [...needs],
    routing,
    transaction,
    readOnly: annotations.readOnlyHint,
    forReaders,
  }));
}
