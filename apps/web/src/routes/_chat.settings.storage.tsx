import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  AuthSettingsWriteScope,
} from "@prismux/core-contracts";
import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import {
  SettingsPageContainer,
  useSettingsSearchTargetId,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { StorageCleanupSections } from "../components/settings/StorageSettings";
import { StorageTreemapSection } from "../components/settings/StorageTreemapSection";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";

export const Route = createFileRoute("/_chat/settings/storage")({
  component: StorageSettingsPage,
});

function StorageSettingsPage() {
  const gt = useGT();
  const { scope } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsScopeNotice target="all">
        {gt("Choose a machine or all machines to manage storage.")}
      </SettingsScopeNotice>
    );
  }
  return (
    <SettingsPageContainer>
      <StorageSections />
    </SettingsPageContainer>
  );
}

function StorageSections() {
  const gt = useGT();
  const primaryId = usePrimaryEnvironmentId();
  const { connectedEnvironments } = useSettingsScope();
  const targetId = useSettingsSearchTargetId();
  const canRead = useEnvironmentScope(primaryId, AuthDiagnosticsReadScope);
  const canMaintain = useEnvironmentScope(primaryId, AuthEnvironmentMaintainScope);
  const canWrite = useEnvironmentScope(primaryId, AuthSettingsWriteScope);
  if (primaryId === null || !canRead) return <StorageCleanupSections />;
  if (connectedEnvironments.some((env) => env.environmentId === primaryId)) {
    return (
      <StorageTreemapSection
        canMaintain={canMaintain && canWrite}
        renderCleanupRules={(local) => (
          <StorageCleanupSections localMaintenance={{ ...local, environmentId: primaryId }} />
        )}
      />
    );
  }
  if (targetId !== "storage-treemap") return <StorageCleanupSections />;
  return (
    <>
      <StorageCleanupSections />
      <SettingsScopeNotice
        inline
        target="environment"
        targetId={targetId}
        eligibleEnvironmentIds={[primaryId]}
      >
        {gt("Choose this computer to inspect its local storage.")}
      </SettingsScopeNotice>
    </>
  );
}
