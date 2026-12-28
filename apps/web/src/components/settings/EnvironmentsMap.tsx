import { useAtomValue } from "@effect/atom-react";
import {
  type ConnectionRouteKind,
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
} from "@prismux/client-runtime/connection";
import { resolveEnvironmentMachineKind } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import {
  AppWindowIcon,
  CircleHelpIcon,
  FoldVerticalIcon,
  GlobeIcon,
  MaximizeIcon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
  UnfoldVerticalIcon,
} from "lucide-react";
import {
  type FocusEvent,
  type KeyboardEvent,
  memo,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { type EnvironmentPresentation, useEnvironments } from "~/state/environments";
import { preparedConnectionsAtom } from "~/state/session";
import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  anchorFleetView,
  buildFleetGraph,
  FLEET_CLIENT_NODE_ID,
  type FleetColumn,
  type FleetDirection,
  type FleetEnvironmentInput,
  type FleetEnvironmentNode,
  type FleetFocus,
  type FleetFoldGroup,
  type FleetGraph,
  type FleetHeldView,
  type FleetLayout,
  type FleetRect,
  type FleetRouteEdge,
  type FleetRouteState,
  type FleetStack,
  type FleetViewTransform,
  fitFleetLayout,
  fleetCanvasHeight,
  fleetEnvironmentNodeId,
  fleetFocusRects,
  fleetLayoutWidth,
  fleetMoreNodeId,
  fleetNeighborhood,
  fleetSearch,
  fleetShapeKey,
  fleetStacks,
  isRouteEdge,
  layoutFleetGraph,
  nextFleetNode,
  zoomFleetView,
} from "./environmentsMap.logic";
import { FleetDetails, type FleetDetailsProps } from "./EnvironmentsMapDetails";

type GT = ReturnType<typeof useGT>;

/** Short maps get a short canvas; a tall one grows to this, then the fit shrinks it or it pans. */
const CANVAS_HEIGHT = { min: 180, max: 640 };
const ARROW_ROVE: Record<string, FleetDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};
const NO_STACKS: ReadonlySet<string> = new Set();
/** Search centres a machine at a scale it can be read at, however far out the map was. */
const FOUND_MIN_SCALE = 0.85;

/** What an opened stack adds fades in over the same time the view takes to make room for it. */
const APPEAR =
  "transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none";

/** How each route state is drawn: the one in use stands out, the rest stay quiet. */
const ROUTE_STYLES: Record<
  FleetRouteState,
  { readonly wire: string; readonly width: number; readonly dash?: string; readonly pill: string }
> = {
  "in-use": {
    wire: "text-success",
    width: 1.75,
    pill: "border-success/70 font-medium text-foreground",
  },
  standby: { wire: "text-muted-foreground/60", width: 1, pill: "border-border" },
  trying: { wire: "text-warning", width: 1, dash: "1 4", pill: "border-warning/60" },
  down: { wire: "text-muted-foreground/60", width: 1, dash: "4 4", pill: "border-dashed" },
  idle: { wire: "text-muted-foreground/40", width: 1, dash: "4 4", pill: "border-dashed" },
  refused: {
    wire: "text-destructive/80",
    width: 1,
    dash: "4 4",
    pill: "border-dashed border-destructive/60 text-destructive",
  },
  offered: { wire: "text-muted-foreground/50", width: 1, dash: "1 4", pill: "border-dotted" },
};

function routeKindLabel(kind: ConnectionRouteKind, gt: GT): string {
  switch (kind) {
    case "loopback":
      return gt("This device");
    case "ssh":
      return "SSH";
    case "lan":
      return "LAN";
    case "vpn":
      return "VPN";
    case "public":
      return gt("Public", { $context: "kind of network route: a public internet address" });
    default:
      return gt("This device");
  }
}

function routeStateLabel(state: FleetRouteState, gt: GT): string {
  switch (state) {
    case "in-use":
      return gt("In use");
    case "standby":
      return gt("Standby", { $context: "a network route that is saved but not carrying traffic" });
    case "trying":
      return gt("Connecting");
    case "down":
      return gt("Not connected");
    case "idle":
      return gt("Not in use");
    case "refused":
      return gt("Sign-in refused");
    case "offered":
      return gt("Not added");
  }
}

function useFleetGraph() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const nowMinute = useNowMinute();
  const prepared = useAtomValue(
    preparedConnectionsAtom(
      environmentIdsKey(environments.map((environment) => environment.environmentId)),
    ),
  );

  const inputs = environments.map((environment, index): FleetEnvironmentInput => {
    const connected = environment.connection.phase === "connected";
    const active = connected ? Option.getOrNull(prepared[index] ?? Option.none()) : null;
    const isWsl = isDesktopLocalConnectionTarget(environment.entry.target);
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      machine: environment.serverConfig
        ? resolveEnvironmentMachineKind(environment.serverConfig)
        : isWsl
          ? "server"
          : null,
      phase: environment.connection.phase,
      enabled: environment.entry.enabled,
      routes: connectionRoutes(environment.entry).map((route) => {
        const kind = connectionRouteKind(route);
        return {
          id: connectionRouteId(route.target),
          kind,
          ...(isWsl ? { label: "WSL" } : {}),
        };
      }),
      activeRouteId: active === null ? null : connectionRouteId(active.target),
      refusedRouteIds: environment.refusedRouteIds,
      offersLinks: false,
      canWriteAccess: false,
      hasLinkAddress: false,
      outgoing: { state: "off" },
    };
  });

  const graph = buildFleetGraph({
    clientLabel: isElectron ? gt("This device") : gt("This browser"),
    environments: inputs,
    connectMachines: [],
    now: DateTime.makeUnsafe(nowMinute),
  });
  return { graph, environments };
}

/**
 * The layout for the graph's current shape at the canvas's width; a status change reuses the last one.
 */
function useFleetLayout(
  graph: FleetGraph,
  stacks: ReadonlyArray<FleetStack>,
  shapeKey: string,
  canvasWidth: number | null,
) {
  const width = canvasWidth === null ? undefined : fleetLayoutWidth(canvasWidth);
  const key = `${shapeKey}\n${width}`;
  const [laid, setLaid] = useState(() => ({ key, layout: layoutFleetGraph(graph, stacks, width) }));
  if (laid.key === key) return laid;
  const next = { key, layout: layoutFleetGraph(graph, stacks, width) };
  setLaid(next);
  return next;
}

/**
 * Live topology map connecting this app to local, WSL, and SSH remote environments.
 * Selecting any machine card opens its live status and SSH route controls below.
 */
export function EnvironmentsMap(props: Pick<FleetDetailsProps, "renderSavedEnvironment">) {
  const { graph, environments } = useFleetGraph();
  const [expanded, setExpanded] = useState(NO_STACKS);
  const stacks = fleetStacks(graph, expanded);
  const key = fleetShapeKey(graph, stacks);
  const [picked, setPicked] = useState<FleetFocus | null>(null);
  const [found, setFound] = useState<string | null>(null);

  const selection =
    picked === null
      ? null
      : (picked.kind === "stack" ? stacks : graph.nodes).some((item) => item.id === picked.id)
        ? picked
        : null;

  const toggleStack = (stackId: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(stackId)) next.add(stackId);
      return next;
    });

  const select = (focus: FleetFocus | null) => {
    setPicked(focus);
    setFound(null);
  };

  return (
    <>
      <FleetCanvas
        graph={graph}
        stacks={stacks}
        shapeKey={key}
        environments={environments}
        selection={selection}
        onSelect={select}
        onToggleStack={toggleStack}
        onFind={(stackId, memberId) => {
          setPicked({ kind: "stack", id: stackId });
          setFound(memberId);
        }}
      />
      <FleetDetails
        {...props}
        graph={graph}
        stacks={stacks}
        environments={environments}
        selection={selection}
        found={found}
        onSelect={select}
        onToggleStack={toggleStack}
      />
    </>
  );
}

interface FleetSceneProps {
  readonly graph: FleetGraph;
  readonly stacks: ReadonlyArray<FleetStack>;
  readonly layout: FleetLayout;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly selection: FleetFocus | null;
  readonly onSelect: (focus: FleetFocus | null) => void;
  readonly onToggleStack: (stackId: string) => void;
}

interface FleetCanvasProps extends Omit<FleetSceneProps, "layout"> {
  readonly shapeKey: string;
  readonly onFind: (stackId: string, memberId: string) => void;
}

function FleetCanvas({ shapeKey: graphKey, onFind, ...scene }: FleetCanvasProps) {
  const gt = useGT();
  const { graph, stacks, onSelect } = scene;
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const { key: layoutKey, layout } = useFleetLayout(graph, stacks, graphKey, width);
  const [query, setQuery] = useState("");
  const [manual, setManual] = useState<FleetHeldView | null>(null);
  const [drawn, setDrawn] = useState({ graphKey, layoutKey, layout, stacks });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    readonly pointerId: number;
    readonly key: string;
    readonly x: number;
    readonly y: number;
    readonly origin: FleetViewTransform;
    moved: boolean;
  } | null>(null);

  if (drawn.layoutKey !== layoutKey) {
    setDrawn({ graphKey, layoutKey, layout, stacks });
    if (drawn.graphKey !== graphKey) {
      const toggled = stacks.find((stack) =>
        drawn.stacks.some((was) => was.id === stack.id && was.expanded !== stack.expanded),
      );
      const before = toggled === undefined ? undefined : drawn.layout.stacks.get(toggled.id);
      const after = toggled === undefined ? undefined : layout.stacks.get(toggled.id);
      if (width !== null && before !== undefined && after !== undefined) {
        const was = manual?.key === drawn.graphKey ? manual : null;
        const from = {
          width,
          height: was?.height ?? fleetCanvasHeight(drawn.layout, width, CANVAS_HEIGHT),
        };
        setManual(
          anchorFleetView({
            key: graphKey,
            from: {
              key: drawn.graphKey,
              held: was,
              view: was?.view ?? fitFleetLayout(drawn.layout, from),
              size: from,
              face: before.face,
            },
            stack: after,
            layout,
            bounds: CANVAS_HEIGHT,
          }),
        );
      } else if (manual !== null && manual.key !== "") {
        setManual({ ...manual, key: "" });
      }
    }
  }

  const held = manual?.key === graphKey ? manual : null;
  const size =
    width === null
      ? null
      : { width, height: held?.height ?? fleetCanvasHeight(layout, width, CANVAS_HEIGHT) };
  const view = held?.view ?? (size === null ? null : fitFleetLayout(layout, size));
  const glide = manual !== null && (held === null || held.glide);
  const setView = (next: FleetViewTransform, eased: boolean) => {
    if (size === null) return;
    setManual({ key: graphKey, view: next, height: size.height, glide: eased, undo: null });
  };
  const zoom = (
    factor: number,
    anchor?: { readonly x: number; readonly y: number },
    eased = true,
  ) => {
    if (view === null || size === null) return;
    setView(
      zoomFleetView(
        view,
        factor,
        anchor ?? { x: size.width / 2, y: size.height / 2 },
        fitFleetLayout(layout, size).scale,
      ),
      eased,
    );
  };
  const fit = () => setManual((current) => (current === null ? null : { ...current, key: "" }));
  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    zoom(
      Math.exp(-event.deltaY * 0.01),
      { x: event.clientX - bounds.left, y: event.clientY - bounds.top },
      false,
    );
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- measures the canvas with ResizeObserver and attaches a non-passive wheel zoom listener
  useEffect(() => {
    if (canvas === null) return;
    const stopObserving = observeResize(canvas, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stopObserving();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [canvas]);

  const reveal = useStableCallback((rect: FleetRect) => {
    if (size === null) return;
    setManual((current) => {
      const shown = current?.key === graphKey ? current.view : fitFleetLayout(layout, size);
      const left = rect.x * shown.scale + shown.x;
      const top = rect.y * shown.scale + shown.y;
      const inside =
        left >= 0 &&
        top >= 0 &&
        left + rect.width * shown.scale <= size.width &&
        top + rect.height * shown.scale <= size.height;
      if (inside) return current;
      return {
        key: graphKey,
        height: size.height,
        glide: true,
        undo: null,
        view: {
          scale: shown.scale,
          x: size.width / 2 - (rect.x + rect.width / 2) * shown.scale,
          y: size.height / 2 - (rect.y + rect.height / 2) * shown.scale,
        },
      };
    });
  });

  const centre = (rect: FleetRect) => {
    if (size === null || view === null) return;
    const scale = Math.max(view.scale, FOUND_MIN_SCALE);
    setView(
      {
        scale,
        x: size.width / 2 - (rect.x + rect.width / 2) * scale,
        y: size.height / 2 - (rect.y + rect.height / 2) * scale,
      },
      true,
    );
  };

  const matchIds = fleetSearch(graph, query);
  const matches = query.trim() === "" ? null : new Set(matchIds);
  const goToFirstMatch = () => {
    const first = matchIds[0];
    if (first === undefined) return;
    const rect = layout.nodes.get(first);
    if (rect !== undefined) {
      onSelect({ kind: "node", id: first });
      centre(rect);
      canvas
        ?.querySelector<HTMLElement>(`[data-fleet-node="${CSS.escape(first)}"]`)
        ?.focus({ preventScroll: true });
      return;
    }
    const stack = stacks.find((entry) => entry.memberIds.includes(first));
    const face = stack === undefined ? undefined : layout.stacks.get(stack.id)?.face;
    if (stack === undefined || face === undefined) return;
    onFind(stack.id, first);
    centre(face);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || view === null || drag.current !== null) return;
    if ((event.target as Element).closest("[data-fleet-item]")) return;
    drag.current = {
      pointerId: event.pointerId,
      key: layoutKey,
      x: event.clientX,
      y: event.clientY,
      origin: view,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    if (current.key !== layoutKey) {
      drag.current = null;
      setDragging(false);
      return;
    }
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.moved && Math.hypot(dx, dy) < 4) return;
    current.moved = true;
    setDragging(true);
    setView({ ...current.origin, x: current.origin.x + dx, y: current.origin.y + dy }, false);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (cancelled) return;
    if (!current.moved) {
      onSelect(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoom(1.25);
    else if (event.key === "-") zoom(0.8);
    else if (event.key === "0") fit();
    else if (event.key === "Escape") onSelect(null);
    else return;
    event.preventDefault();
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-t-xl border-b border-border/60 bg-background/50 px-3 py-1.5">
        <div className="w-48">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              type="search"
              value={query}
              aria-label={gt("Find a machine on the map")}
              placeholder={gt("Find a machine")}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  goToFirstMatch();
                } else if (event.key === "Escape" && query !== "") {
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </InputGroup>
        </div>
        <p role="status" className="min-w-0 text-2xs text-muted-foreground">
          {matches === null
            ? null
            : matchIds.length === 0
              ? gt("No machine by that name")
              : gt("{count, plural, one {# match} other {# matches}}", {
                  count: matchIds.length,
                  $context: "how many machines a search by name found",
                })}
        </p>
        <div className="ml-auto flex items-center gap-2">
          <Popover>
            <PopoverTrigger
              render={
                <Button size="icon-xs" variant="ghost" aria-label={gt("How to use the map")}>
                  <CircleHelpIcon />
                </Button>
              }
            />
            <PopoverPopup align="end" width="sm" padding="compact">
              <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                <li>{gt("Select a machine to manage it.")}</li>
                <li>{gt("Drag the canvas to pan, or use zoom and fit controls below.")}</li>
              </ul>
            </PopoverPopup>
          </Popover>
        </div>
      </div>
      <div
        ref={setCanvas}
        data-dragging={dragging || undefined}
        data-glide={glide || undefined}
        className="relative min-h-45 cursor-grab touch-none overflow-clip bg-background/50 select-none data-dragging:cursor-grabbing data-glide:transition-[height,background-size,background-position] data-glide:duration-200 data-glide:ease-out motion-reduce:transition-none"
        style={
          view === null || size === null
            ? undefined
            : {
                height: size.height,
                backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
                backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`,
                backgroundPosition: `${view.x}px ${view.y}px`,
              }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => endDrag(event, false)}
        onPointerCancel={(event) => endDrag(event, true)}
        onLostPointerCapture={(event) => endDrag(event, true)}
        onKeyDown={onKeyDown}
      >
        {view === null ? null : (
          <div
            data-fleet-scene
            className="absolute top-0 left-0 origin-top-left in-data-dragging:will-change-transform in-data-glide:transition-transform in-data-glide:duration-200 in-data-glide:ease-out motion-reduce:transition-none"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
          >
            <FleetScene {...scene} layout={layout} matches={matches} onReveal={reveal} />
          </div>
        )}
      </div>
      <div className="flex items-end justify-between gap-3 bg-background/50 px-3 pb-2">
        <FleetLegend />
        <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Zoom out")}
            onClick={() => zoom(0.8)}
          >
            <MinusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Zoom in")}
            onClick={() => zoom(1.25)}
          >
            <PlusIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Fit the map to view")}
            disabled={held === null}
            onClick={fit}
          >
            <MaximizeIcon />
          </Button>
        </div>
      </div>
    </>
  );
}

function FleetLegend() {
  const gt = useGT();
  const sample = (state: FleetRouteState) => (
    <svg aria-hidden viewBox="0 0 18 4" className={cn("h-1 w-4.5", ROUTE_STYLES[state].wire)}>
      <path
        d="M0 2H18"
        stroke="currentColor"
        strokeWidth={ROUTE_STYLES[state].width + 0.25}
        strokeDasharray={ROUTE_STYLES[state].dash}
      />
    </svg>
  );
  return (
    <ul
      aria-label={gt("How to read the lines")}
      className="flex min-w-0 items-center gap-x-3 overflow-clip pb-1 text-2xs whitespace-nowrap text-muted-foreground"
    >
      <li className="flex items-center gap-1.5">
        {sample("in-use")}
        {routeStateLabel("in-use", gt)}
      </li>
      <li className="flex items-center gap-1.5">
        {sample("standby")}
        {routeStateLabel("standby", gt)}
      </li>
      <li className="flex items-center gap-1.5">
        {sample("down")}
        {gt("Offline")}
      </li>
    </ul>
  );
}

function connectionStateText(
  node: FleetEnvironmentNode,
  environment: EnvironmentPresentation | undefined,
  refused: boolean,
  gt: GT,
): string {
  if (!node.enabled && node.phase !== "unsupported") {
    return gt("Off", { $context: "environment switched off" });
  }
  if (refused) return gt("Sign-in refused");
  switch (node.phase) {
    case "connected":
      return gt("Connected");
    case "connecting":
      return gt("Connecting…");
    case "reconnecting":
      return environment?.connection.awaitingApproval
        ? gt("Waiting for approval")
        : gt("Reconnecting…");
    case "unsupported":
      return gt("Client not supported");
    case "error":
      return gt("Connection failed");
    case "offline":
      return gt("Offline");
    case "available":
      return gt("Not connected");
  }
}

function foldGroupLabel(group: FleetFoldGroup, gt: GT): string {
  switch (group) {
    case "offline":
      return gt("Offline");
    case "off":
      return gt("Switched off", { $context: "environments the user has switched off in this app" });
    case "update":
      return gt("Need an update", {
        $context: "environments running a version this app cannot talk to",
      });
    case "not-added":
      return gt("Not added");
  }
}

const COLUMN_TITLES = (gt: GT): Record<FleetColumn, string> => ({
  client: gt("This app"),
  environments: gt("Environments"),
  targets: gt("Environments"),
});

const FleetScene = memo(function FleetScene({
  graph,
  stacks,
  layout,
  environments,
  selection,
  matches,
  onSelect,
  onToggleStack,
  onReveal,
}: FleetSceneProps & {
  readonly matches: ReadonlySet<string> | null;
  readonly onReveal: (rect: FleetRect) => void;
}) {
  const gt = useGT();
  const [hover, setHover] = useState<FleetFocus | null>(null);
  const [roving, setRoving] = useState(FLEET_CLIENT_NODE_ID);
  const focus = hover ?? selection;
  const lit = focus === null ? null : fleetNeighborhood(graph, stacks, focus);
  const environmentById = new Map(
    environments.map((environment) => [
      fleetEnvironmentNodeId(environment.environmentId),
      environment,
    ]),
  );
  const routeEdges = graph.edges.filter(isRouteEdge);
  const focusRects = fleetFocusRects(layout);
  const tabStop = focusRects.has(roving) ? roving : FLEET_CLIENT_NODE_ID;
  const titles = COLUMN_TITLES(gt);

  const isSelected = (kind: FleetFocus["kind"], id: string) =>
    selection?.kind === kind && selection.id === id;
  const fade = (dimmed: boolean) =>
    cn(
      "transition-opacity duration-150 motion-reduce:transition-none",
      dimmed && "opacity-40 forced-colors:opacity-60",
    );
  const fadeLine = (dimmed: boolean) =>
    cn(
      "transition-opacity duration-150 motion-reduce:transition-none",
      dimmed && "opacity-25 forced-colors:opacity-40",
    );
  const fadeName = (dimmed: boolean) =>
    cn(
      "transition-colors duration-150 motion-reduce:transition-none",
      dimmed && "border-border/50 font-normal text-muted-foreground/45",
    );
  const routeLit = (edge: FleetRouteEdge) => lit === null || lit.edges.has(edge.id);
  const routePaintOrder =
    lit === null ? routeEdges : routeEdges.toSorted((a, b) => +routeLit(a) - +routeLit(b));
  const nodeDimmed = (id: string) =>
    layout.stacks.has(id)
      ? false
      : (lit !== null && !lit.nodes.has(id)) || (matches !== null && !matches.has(id));
  const stackLit = (stack: FleetStack) =>
    lit === null || stack.edgeIds.some((id) => lit.edges.has(id));
  const stackDimmed = (stack: FleetStack) =>
    !stackLit(stack) || (matches !== null && !stack.memberIds.some((id) => matches.has(id)));
  const holdsSelection = (stack: FleetStack) =>
    selection?.kind === "node" &&
    !layout.nodes.has(selection.id) &&
    stack.memberIds.includes(selection.id);

  const hoverProps = (target: FleetFocus) => ({
    onPointerEnter: () => setHover(target),
    onPointerLeave: () => setHover(null),
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const direction = ARROW_ROVE[event.key];
    const from = (event.target as HTMLElement).closest<HTMLElement>("[data-fleet-node]");
    if (direction === undefined || from === null) return;
    event.preventDefault();
    const next = nextFleetNode(focusRects, from.dataset.fleetNode ?? "", direction);
    const rect = next === null ? undefined : focusRects.get(next);
    if (next === null || rect === undefined) return;
    event.currentTarget
      .querySelector<HTMLElement>(`[data-fleet-node="${CSS.escape(next)}"]`)
      ?.focus({ preventScroll: true });
    onReveal(rect);
  };

  const focusProps = (target: FleetFocus, rect: FleetRect, label: string) => ({
    type: "button" as const,
    "data-fleet-item": "",
    "data-fleet-node": target.id,
    "aria-label": label,
    "aria-pressed": isSelected(target.kind, target.id),
    tabIndex: target.id === tabStop ? 0 : -1,
    style: { left: rect.x, top: rect.y, width: rect.width, height: rect.height },
    onClick: () => {
      onSelect(isSelected(target.kind, target.id) ? null : target);
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      setRoving(target.id);
      setHover(target);
      if (event.currentTarget.matches(":focus-visible")) onReveal(rect);
    },
    onBlur: () => setHover(null),
    ...hoverProps(target),
  });

  const nodeClass = (id: string) =>
    cn(
      "absolute flex cursor-pointer items-center text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset forced-colors:focus-visible:outline-2 forced-colors:aria-pressed:outline-2",
      fade(nodeDimmed(id)),
    );

  return (
    <div
      role="group"
      aria-label={gt("Map of your machines")}
      aria-description={gt(
        "Arrow keys move between machines. Enter opens a machine's details and SSH routes. Plus and minus zoom, zero fits the map.",
      )}
      onKeyDown={onKeyDown}
    >
      {layout.columns.map((column) => (
        <p
          key={column.id}
          aria-hidden
          style={{ left: column.x }}
          className="absolute top-0 text-2xs font-medium whitespace-nowrap text-muted-foreground"
        >
          {titles[column.id]}
        </p>
      ))}
      <svg
        width={layout.width}
        height={layout.height}
        className="absolute top-0 left-0 overflow-visible"
        fill="none"
        strokeLinecap="round"
      >
        {routePaintOrder.map((edge) => {
          const geometry = layout.routes.get(edge.id);
          if (geometry === undefined) return null;
          const style = ROUTE_STYLES[edge.state];
          return (
            <path
              key={edge.id}
              d={geometry.d}
              stroke="currentColor"
              strokeWidth={style.width}
              strokeDasharray={style.dash}
              className={cn(style.wire, fadeLine(!routeLit(edge)))}
            />
          );
        })}
        {stacks.map((stack) => {
          const geometry = layout.stacks.get(stack.id);
          if (geometry === undefined) return null;
          const onPath = stackLit(stack);
          return geometry.lines.map((line) => (
            <path
              key={`${stack.id}:${line.d}`}
              d={line.d}
              stroke="currentColor"
              strokeWidth={ROUTE_STYLES.idle.width}
              strokeDasharray={ROUTE_STYLES.idle.dash}
              className={cn(ROUTE_STYLES.idle.wire, fadeLine(lit !== null && !onPath))}
            />
          ));
        })}
      </svg>
      {routeEdges.map((edge) => {
        const geometry = layout.routes.get(edge.id);
        if (geometry === undefined) return null;
        const { pill } = geometry;
        return (
          <span
            key={edge.id}
            aria-hidden
            style={{ left: pill.x, top: pill.y, width: pill.width, height: pill.height }}
            className={cn(
              "absolute flex items-center justify-center rounded-full border bg-card px-1.5 text-2xs leading-none text-muted-foreground",
              routeLit(edge) && ROUTE_STYLES[edge.state].pill,
              routeLit(edge) && "z-1",
              fadeName(!routeLit(edge)),
            )}
          >
            <span className="truncate">
              {edge.routeLabel ?? routeKindLabel(edge.routeKind, gt)}
            </span>
          </span>
        );
      })}
      {stacks.map((stack) => {
        const geometry = layout.stacks.get(stack.id);
        if (geometry === undefined) return null;
        const { face, tray, more } = geometry;
        const count = stack.memberIds.length;
        const range =
          stack.firstLabel === stack.lastLabel
            ? stack.firstLabel
            : `${stack.firstLabel} … ${stack.lastLabel}`;
        const group = stack.group === null ? null : foldGroupLabel(stack.group, gt);
        const spoken =
          group !== null
            ? `${group}: ${count}, ${range}`
            : `${range}: ${gt("{machines, plural, one {# machine} other {# machines}}", { machines: count })}`;
        const ToggleIcon = stack.expanded ? FoldVerticalIcon : UnfoldVerticalIcon;
        const hidden = count - stack.shownIds.length;
        return (
          <div key={stack.id} className={fade(stackDimmed(stack))}>
            {[8, 4].map((lift) => (
              <div
                key={lift}
                aria-hidden
                style={{
                  left: face.x + lift,
                  top: face.y - lift,
                  width: face.width,
                  height: face.height,
                }}
                className={cn(
                  "absolute rounded-lg border border-border bg-card transition-opacity duration-200 ease-out motion-reduce:transition-none",
                  group !== null && "border-dashed",
                  stack.expanded && "opacity-0",
                )}
              />
            ))}
            {tray === null ? null : (
              <div
                aria-hidden
                style={{ left: tray.x, top: tray.y, width: tray.width, height: tray.height }}
                className={cn(
                  "absolute rounded-xl border border-border/70 bg-foreground/3",
                  APPEAR,
                )}
              />
            )}
            <button
              {...focusProps({ kind: "stack", id: stack.id }, face, spoken)}
              className={cn(
                nodeClass(stack.id),
                "flex-col items-stretch overflow-clip rounded-lg border border-foreground/25 bg-card hover:border-foreground/50",
                group !== null && "border-dashed",
                holdsSelection(stack) && "ring-2 ring-primary ring-inset forced-colors:outline-2",
              )}
            >
              <span className="flex min-h-0 min-w-0 flex-1 flex-col justify-center px-2.5 pr-8">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-xs leading-4 font-semibold text-foreground">
                    {group ?? range}
                  </span>
                  {group === null ? null : (
                    <span className="shrink-0 rounded-full bg-muted px-1.5 text-2xs leading-4 text-muted-foreground tabular-nums forced-colors:border">
                      {count}
                    </span>
                  )}
                </span>
                <span className="block truncate text-2xs leading-4 text-muted-foreground">
                  {range}
                </span>
              </span>
            </button>
            <button
              type="button"
              data-fleet-item=""
              tabIndex={stack.id === tabStop ? 0 : -1}
              aria-label={
                stack.expanded
                  ? gt("Collapse these machines")
                  : hidden > 0
                    ? gt("Show the first {shown} machines on the map", {
                        shown: stack.shownIds.length,
                      })
                    : gt("Show each machine on the map")
              }
              aria-expanded={stack.expanded}
              style={{
                left: face.x + face.width - 28,
                top: face.y + face.height / 2 - 11,
              }}
              className="absolute flex size-5.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={() => onToggleStack(stack.id)}
            >
              <ToggleIcon aria-hidden className="size-3.5" />
            </button>
            {more === null ? null : (
              <button
                type="button"
                data-fleet-item=""
                data-fleet-node={fleetMoreNodeId(stack.id)}
                tabIndex={fleetMoreNodeId(stack.id) === tabStop ? 0 : -1}
                style={{ left: more.x, top: more.y, width: more.width, height: more.height }}
                className={cn(
                  "absolute flex cursor-pointer items-center rounded-md border border-dashed border-foreground/30 px-2 text-2xs leading-none text-muted-foreground outline-none hover:border-foreground/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  APPEAR,
                )}
                onClick={() => onSelect({ kind: "stack", id: stack.id })}
                onFocus={() => setRoving(fleetMoreNodeId(stack.id))}
              >
                <span className="truncate">
                  {gt("and {count} more", {
                    count: hidden,
                    $context: "a card standing for the machines of a group that are not drawn",
                  })}
                </span>
              </button>
            )}
          </div>
        );
      })}
      {graph.nodes.map((node) => {
        const rect = layout.nodes.get(node.id);
        if (rect === undefined) return null;
        const target = { kind: "node", id: node.id } as const;
        if (node.kind === "client") {
          const ClientIcon = isElectron ? AppWindowIcon : GlobeIcon;
          return (
            <button
              key={node.id}
              {...focusProps(target, rect, node.label)}
              className={cn(
                nodeClass(node.id),
                "gap-2 rounded-full border border-foreground/25 bg-card px-3.5 text-foreground hover:border-foreground/50",
              )}
            >
              <ClientIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-semibold">{node.label}</span>
            </button>
          );
        }
        if (node.kind !== "environment") {
          return null;
        }
        const environment = environmentById.get(node.id);
        const routes = routeEdges.filter((edge) => edge.to === node.id);
        const refused = routes.length > 0 && routes.every((edge) => edge.state === "refused");
        const status = connectionStateText(node, environment, refused, gt);
        if (rect.height < 32) {
          return (
            <button
              key={node.id}
              {...focusProps(target, rect, `${node.label}, ${status}`)}
              className={cn(
                nodeClass(node.id),
                "gap-1.5 rounded-md border border-dashed border-foreground/25 bg-card px-2 text-foreground/90 hover:border-foreground/50 hover:text-foreground",
                APPEAR,
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  node.enabled ? connectionPhaseDotClassName(node.phase) : "bg-muted-foreground/40",
                )}
              />
              <span className="truncate text-2xs leading-none">{node.label}</span>
            </button>
          );
        }
        const dimmed = !node.enabled || node.phase === "unsupported";
        return (
          <button
            key={node.id}
            {...focusProps(
              target,
              rect,
              [
                node.label,
                status,
                ...routes.map(
                  (edge) =>
                    `${edge.routeLabel ?? routeKindLabel(edge.routeKind, gt)}: ${routeStateLabel(edge.state, gt)}`,
                ),
              ].join(", "),
            )}
            className={cn(
              nodeClass(node.id),
              "gap-2 rounded-lg border bg-card px-2.5 text-card-foreground shadow-sm/5 hover:border-foreground/45",
              dimmed ? "border-dashed border-foreground/25" : "border-foreground/20",
            )}
          >
            <span
              className={cn(
                "relative flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80 forced-colors:border",
                dimmed && "opacity-60",
              )}
            >
              <EnvironmentMachineIcon kind={node.machine ?? "server"} className="size-3.5" />
              <span
                aria-hidden
                className={cn(
                  "absolute -right-1 -bottom-1 size-2.5 rounded-full border-2 border-card",
                  node.enabled ? connectionPhaseDotClassName(node.phase) : "bg-muted-foreground/40",
                )}
              />
            </span>
            <span className={cn("min-w-0 flex-1 pr-1.5", dimmed && "opacity-70")}>
              <span className="line-clamp-2 text-xs leading-4 font-semibold [overflow-wrap:anywhere]">
                {node.label}
              </span>
              <span className="block truncate text-2xs leading-4 text-muted-foreground">
                {status}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
});
