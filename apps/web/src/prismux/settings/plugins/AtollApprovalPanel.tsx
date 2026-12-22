import { msg, useMessages } from "gt-react";
import { RadioIcon, RefreshCwIcon, ShieldCheckIcon } from "lucide-react";
import {
  SettingsPageContainer,
  SettingsSection,
  SettingsRow,
} from "../../../components/settings/settingsLayout";
import { Button } from "../../../components/ui/button";
import { Spinner } from "../../../components/ui/spinner";
import { useOptionalPrismuxRuntime } from "../../PrismuxRuntimeProvider";
import { atollStateLabel, useAtollStatus } from "./atollStatus";

export default function AtollApprovalPanel() {
  const resolve = useMessages();
  const runtime = useOptionalPrismuxRuntime();
  const { status, refresh } = useAtollStatus(runtime?.daemon);
  return (
    <SettingsPageContainer>
      <SettingsSection
        title={resolve(msg("Atoll approvals"))}
        icon={<RadioIcon className="size-4" />}
        headerAction={
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCwIcon className="size-3.5" />
            {resolve(msg("Refresh"))}
          </Button>
        }
      >
        <SettingsRow
          title={
            <span role="status" className="inline-flex items-center gap-2">
              {status ? (
                <>
                  <span
                    aria-hidden="true"
                    className={
                      status.state === "connected"
                        ? "size-2 rounded-full bg-success"
                        : status.state === "idle"
                          ? "size-2 rounded-full bg-muted-foreground"
                          : "size-2 rounded-full bg-warning"
                    }
                  />
                  {atollStateLabel(status)}
                </>
              ) : (
                <Spinner className="size-4" />
              )}
            </span>
          }
          description={resolve(
            msg("Enable local app approvals in Atoll, then start a supported agent in Prismux."),
          )}
        />
        <SettingsRow
          title={resolve(msg("Managed sessions"))}
          control={
            <span className="font-mono tabular-nums">
              {status?.sessions ?? <Spinner className="size-3.5" />}
            </span>
          }
        >
          {status && status.agents.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {status.agents.map((agent) => (
                <span
                  key={agent.name}
                  className="inline-flex items-center gap-2 rounded-full bg-foreground/5 px-3 py-1 text-xs ring-1 ring-inset ring-foreground/10"
                >
                  {agent.name}
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {agent.count}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
        </SettingsRow>
        <SettingsRow
          title={resolve(msg("Pending approvals"))}
          control={
            <span className="font-mono tabular-nums">
              {status?.pending ?? <Spinner className="size-3.5" />}
            </span>
          }
        />
      </SettingsSection>
      <SettingsSection
        title={resolve(msg("Approval permissions"))}
        icon={<ShieldCheckIcon className="size-4" />}
      >
        <SettingsRow
          title={resolve(msg("Allow once or deny"))}
          description={resolve(
            msg(
              "Only selected sessions use this bridge. Other sessions keep their own approval settings.",
            ),
          )}
        />
        <SettingsRow
          title={resolve(msg("Local fallback"))}
          description={resolve(
            msg(
              "Sensitive or incomplete requests stay in Prismux. If Atoll disconnects, you can still respond here.",
            ),
          )}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
