import { createEnvironmentWorkspaceAtoms } from "@prismux/client-runtime/state/workspaces";

import { environmentCatalog } from "../connection/catalog";
import { environmentSnapshotAtom } from "./shell";

export const environmentWorkspaces = createEnvironmentWorkspaceAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: environmentSnapshotAtom,
});
