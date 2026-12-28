import { connectionStatusTitle } from "@prismux/client-runtime/connection";
import { resolveEnvironmentMachineKind } from "@prismux/core-contracts";
import { LegendList } from "@legendapp/list/react";
import { useGT, useMessages } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import {
  type FleetFocus,
  type FleetGraph,
  type FleetNode,
  type FleetStack,
} from "./environmentsMap.logic";
import { savedBackendStatus } from "./SavedEnvironmentRows";

export interface FleetDetailsProps {
  readonly graph: FleetGraph;
  readonly stacks: ReadonlyArray<FleetStack>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  /** The machine a map search landed on inside the selected stack. */
  readonly found: string | null;
  readonly selection: FleetFocus | null;
  readonly onSelect: (focus: FleetFocus | null) => void;
  readonly onToggleStack: (stackId: string) => void;
  /** The list's own row for a saved SSH environment, or null for local/WSL machines. */
  readonly renderSavedEnvironment: (environment: EnvironmentPresentation) => ReactNode;
}

const SECTION = "px-3 py-3 sm:px-4";
const MEMBER_ROW_HEIGHT = 28;
const MEMBER_LIST_ROWS = 9;

interface StackMember {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

/** Selected machine details shown directly below the topology map. */
export function FleetDetails(props: FleetDetailsProps) {
  const { graph, stacks, selection, onSelect } = props;
  const gt = useGT();
  const panel = useRef<HTMLDivElement>(null);
  const node =
    selection?.kind === "node" ? graph.nodes.find((entry) => entry.id === selection.id) : undefined;
  const stack =
    selection?.kind === "stack" ? stacks.find((entry) => entry.id === selection.id) : undefined;

  const selectWithin = (focus: FleetFocus) => {
    onSelect(focus);
    panel.current?.focus();
  };

  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="group"
      aria-label={gt("Details")}
      className="min-h-20 border-t border-border/60 text-xs outline-none"
    >
      {stack ? (
        <StackDetails
          key={`${stack.id}:${props.found ?? ""}`}
          stack={stack}
          graph={graph}
          environments={props.environments}
          found={props.found}
          onSelect={selectWithin}
          onToggle={() => props.onToggleStack(stack.id)}
        />
      ) : node ? (
        <NodeDetails {...props} key={node.id} node={node} />
      ) : (
        <FleetSummary graph={graph} />
      )}
    </div>
  );
}

function Heading({
  children,
  detail,
}: {
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <h3 className="text-sm font-medium text-foreground">{children}</h3>
      {detail ? <span className="text-muted-foreground">{detail}</span> : null}
    </div>
  );
}

function FleetSummary({ graph }: { readonly graph: FleetGraph }) {
  const gt = useGT();
  const hosts = graph.nodes.filter((entry) => entry.kind === "environment");
  const connected = hosts.filter((entry) => entry.phase === "connected").length;
  return (
    <div className={SECTION}>
      <Heading
        detail={gt("{connected} of {total} connected", {
          connected,
          total: hosts.length,
        })}
      >
        {gt("{machines, plural, one {# machine} other {# machines}}", { machines: hosts.length })}
      </Heading>
      <p className="text-muted-foreground">
        {gt("Select a machine on the map to inspect its status or manage SSH routes.")}
      </p>
    </div>
  );
}

function StackDetails({
  stack,
  graph,
  environments,
  found,
  onSelect,
  onToggle,
}: {
  readonly stack: FleetStack;
  readonly graph: FleetGraph;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly found: string | null;
  readonly onSelect: (focus: FleetFocus) => void;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const [query, setQuery] = useState(found === null ? "" : (nodeById.get(found)?.label ?? ""));
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const members = stack.memberIds.flatMap((id): StackMember[] => {
    const node = nodeById.get(id);
    if (node === undefined || node.kind !== "environment") return [];
    const environment = environmentById.get(node.environmentId);
    return [
      {
        id,
        label: node.label,
        detail:
          environment === undefined ? gt("Not added") : savedBackendStatus(environment, m).text,
      },
    ];
  });
  const needle = query.trim().toLocaleLowerCase();
  const shown =
    needle === ""
      ? members
      : members.filter((member) => member.label.toLocaleLowerCase().includes(needle));
  const range =
    stack.firstLabel === stack.lastLabel
      ? stack.firstLabel
      : `${stack.firstLabel} … ${stack.lastLabel}`;

  return (
    <div className={SECTION}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Heading
          detail={gt("{count, plural, one {# environment} other {# environments}}", {
            count: members.length,
          })}
        >
          {range}
        </Heading>
        <Button size="xs" variant="outline" onClick={onToggle}>
          {stack.expanded
            ? gt("Collapse", { $context: "button: folds a group of machines back into one card" })
            : gt("Show on map")}
        </Button>
      </div>
      {members.length > MEMBER_LIST_ROWS ? (
        <div className="mb-1.5 flex items-center gap-3">
          <div className="w-56">
            <Input
              size="compact"
              type="search"
              value={query}
              aria-label={gt("Filter these machines by name")}
              placeholder={gt("Filter by name")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {needle === "" ? null : (
            <span role="status" className="text-muted-foreground">
              {gt("{shown} of {count}", { shown: shown.length, count: members.length })}
            </span>
          )}
        </div>
      ) : null}
      <div
        className="-mx-1.5"
        style={{ height: Math.min(shown.length, MEMBER_LIST_ROWS) * MEMBER_ROW_HEIGHT }}
      >
        <LegendList<StackMember>
          data={shown}
          keyExtractor={(member) => member.id}
          estimatedItemSize={MEMBER_ROW_HEIGHT}
          drawDistance={MEMBER_ROW_HEIGHT * MEMBER_LIST_ROWS}
          recycleItems
          className="h-full overscroll-contain"
          renderItem={({ item }) => (
            <button
              type="button"
              style={{ height: MEMBER_ROW_HEIGHT }}
              className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={() => onSelect({ kind: "node", id: item.id })}
            >
              <span className="truncate font-medium text-foreground">{item.label}</span>
              <span className="truncate text-muted-foreground">{item.detail}</span>
            </button>
          )}
        />
      </div>
    </div>
  );
}

function Reconnect({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const { phase } = environment.connection;
  if (!environment.entry.enabled || phase === "connected" || phase === "unsupported") return null;
  return (
    <div className={cn(SECTION, "flex flex-wrap items-center gap-2 border-t border-border/60")}>
      <span className="text-muted-foreground">{savedBackendStatus(environment, m).text}</span>
      <Button
        size="xs"
        variant="outline"
        disabled={phase === "connecting"}
        onClick={() => void retryNow(environment.environmentId)}
      >
        {gt("Reconnect")}
      </Button>
    </div>
  );
}

function NodeDetails({
  node,
  graph,
  environments,
  renderSavedEnvironment,
}: Pick<FleetDetailsProps, "graph" | "environments" | "renderSavedEnvironment"> & {
  readonly node: FleetNode;
}) {
  const gt = useGT();
  const m = useMessages();

  if (node.kind === "client") {
    const hosts = graph.nodes.filter((entry) => entry.kind === "environment");
    return (
      <div className={SECTION}>
        <Heading
          detail={gt("{connected} of {total} connected", {
            connected: hosts.filter((entry) => entry.phase === "connected").length,
            total: hosts.length,
          })}
        >
          {node.label}
        </Heading>
        <p className="text-muted-foreground">
          {gt("Each line from here is a saved route to an environment.")}
        </p>
      </div>
    );
  }

  if (node.kind !== "environment") {
    return null;
  }

  const environment = environments.find((entry) => entry.environmentId === node.environmentId);
  if (!environment) return null;

  const saved = renderSavedEnvironment(environment);
  return (
    <>
      {saved ?? (
        <EnvironmentRow
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          label={environment.label}
          subtitle={
            <>
              <EnvironmentTransportLabel environment={environment} />
              {" · "}
              {connectionStatusTitle(environment.connection, m)}
              {environment.serverConfig
                ? ` · ${environment.serverConfig.environment.serverVersion}`
                : ""}
            </>
          }
        />
      )}
      {saved !== null ? <Reconnect environment={environment} /> : null}
    </>
  );
}
