import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
} from "@prismux/core-contracts";
import { type ComponentProps, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { ProviderModelsSection } from "./ProviderModelsSection";

function section(props: Partial<ComponentProps<typeof ProviderModelsSection>>) {
  return (
    <ProviderModelsSection
      instanceId={ProviderInstanceId.make("claude")}
      driverKind={ProviderDriverKind.make("claude")}
      models={[]}
      customModels={[]}
      canManageCustomModels
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onChange={async () => true}
      onHiddenModelsChange={() => {}}
      onFavoriteModelsChange={() => {}}
      onToggleFavorite={() => {}}
      onModelOrderChange={() => {}}
      {...props}
    />
  );
}

it("lists a favorite the provider no longer reports so it can be unstarred", async () => {
  const onToggleFavorite = vi.fn();
  await using screen = await render(
    section({ favoriteModels: ["retired-model"], onToggleFavorite }),
  );
  await screen.getByRole("button", { name: "Remove retired-model from favorites" }).click();
  expect(onToggleFavorite).toHaveBeenCalledWith("retired-model");
});

it("keeps custom model drafts until they save, so a failed save can be retried", async () => {
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  const addCustomModel = screen.getByRole("button", { name: "Add custom model" });
  const input = screen.getByRole("textbox");
  const add = screen.getByRole("button", { name: "Add", exact: true });

  await userEvent.click(addCustomModel);
  await userEvent.type(input, "my-model{Enter}");
  await expect.element(add).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(saves).toHaveLength(1);
  await act(() => saves[0]!(false));
  await expect.element(add).toBeEnabled();
  await expect.element(input).toHaveValue("my-model");

  await userEvent.click(add);
  await act(() => saves[1]!(true));
  await expect.element(input).not.toBeInTheDocument();

  // A save the user cancelled must not close the draft opened after it.
  await userEvent.click(addCustomModel);
  await userEvent.type(input, "other-model{Enter}");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(addCustomModel);
  await act(() => saves[2]!(true));
  await expect.element(add).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "Edit kept-model", exact: true }));
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await userEvent.fill(displayName, "Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[3]!(false));
  await expect.element(displayName).toHaveValue("Renamed");
  await userEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await act(() => saves[4]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

it("keeps changes typed while an earlier save succeeds", async () => {
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  await screen.getByRole("button", { name: "Edit kept-model", exact: true }).click();
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  const save = screen.getByRole("button", { name: "Save", exact: true });
  await userEvent.fill(displayName, "Submitted draft");
  await save.click();
  await userEvent.fill(displayName, "New draft");
  await act(() => saves[0]!(true));
  await expect.element(displayName).toHaveValue("New draft");
  await save.click();
  await act(() => saves[1]!(true));
  await expect.element(displayName).not.toBeInTheDocument();
});

const models: ServerProviderModel[] = ["a", "b", "c", "d", "e"].map((id) => ({
  slug: `model-${id}`,
  name: `Model ${id.toUpperCase()}`,
  isCustom: false,
  capabilities: null,
}));

function StatefulModelsSection() {
  const [hiddenModels, setHiddenModels] = useState<ReadonlyArray<string>>(
    models.map((model) => model.slug),
  );
  return section({ models, hiddenModels, onHiddenModelsChange: setHiddenModels });
}

const rowSlugs = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-model-slug]"), (row) =>
    row.getAttribute("data-model-slug"),
  );

it("keeps a model in place when it is shown again after disabling all", async () => {
  await using screen = await render(<StatefulModelsSection />);
  const order = models.map((model) => model.slug);
  expect(rowSlugs(screen.container)).toEqual(order);

  const toggle = screen.getByRole("switch", { name: "Show Model C in the model picker" });
  await toggle.click();
  await expect.element(toggle).toBeChecked();

  expect(rowSlugs(screen.container)).toEqual(order);
});

it("regroups the list when all models are disabled and enabled again", async () => {
  await using screen = await render(<StatefulModelsSection />);
  const toggle = screen.getByRole("switch", { name: "Show Model C in the model picker" });
  await toggle.click();
  await expect.element(toggle).toBeChecked();

  await screen.getByRole("button", { name: "Disable all" }).click();
  await screen.getByRole("button", { name: "Enable all" }).click();
  await expect.element(toggle).toBeChecked();

  expect(rowSlugs(screen.container)).toEqual(models.map((model) => model.slug));
});

function createPointerEvent(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

function readTranslateY(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") return 0;
  return new DOMMatrix(transform).m42;
}

async function performPointerDrag(options: {
  readonly source: HTMLElement;
  readonly target: HTMLElement;
  readonly steps?: number;
  readonly onMidDrag?: () => Promise<void> | void;
}): Promise<void> {
  const steps = options.steps ?? 8;
  const sourceRect = options.source.getBoundingClientRect();
  const targetRect = options.target.getBoundingClientRect();
  const startX = sourceRect.left + sourceRect.width / 2;
  const startY = sourceRect.top + sourceRect.height / 2;
  const endX = startX;
  const endY = targetRect.top + targetRect.height / 2;

  let released = false;
  using _release = {
    [Symbol.dispose]: () => {
      if (!released) {
        document.dispatchEvent(createPointerEvent("pointerup", endX, endY));
      }
    },
  };

  await act(() => {
    options.source.dispatchEvent(createPointerEvent("pointerdown", startX, startY));
  });

  for (let step = 1; step <= steps; step += 1) {
    const progress = step / steps;
    const currentY = startY + (endY - startY) * progress;
    await act(() => {
      document.dispatchEvent(createPointerEvent("pointermove", endX, currentY));
    });
  }

  await options.onMidDrag?.();

  await act(() => {
    released = true;
    document.dispatchEvent(createPointerEvent("pointerup", endX, endY));
  });
}

function StatefulSortableModelsSection(props: {
  readonly initialOrder?: ReadonlyArray<string>;
  readonly initialFavorites?: ReadonlyArray<string>;
  readonly initialHidden?: ReadonlyArray<string>;
  readonly onModelOrderChangeSpy?: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavoriteSpy?: (slug: string) => void;
  readonly onHiddenModelsChangeSpy?: (
    next: ReadonlyArray<string>,
    affected: ReadonlyArray<string>,
  ) => void;
}) {
  const [modelOrder, setModelOrder] = useState<ReadonlyArray<string>>(props.initialOrder ?? []);
  const [favoriteModels, setFavoriteModels] = useState<ReadonlyArray<string>>(
    props.initialFavorites ?? [],
  );
  const [hiddenModels, setHiddenModels] = useState<ReadonlyArray<string>>(
    props.initialHidden ?? [],
  );

  return section({
    models,
    modelOrder,
    favoriteModels,
    hiddenModels,
    onModelOrderChange: (next) => {
      setModelOrder(next);
      props.onModelOrderChangeSpy?.(next);
    },
    onToggleFavorite: (slug) => {
      setFavoriteModels((current) =>
        current.includes(slug) ? current.filter((item) => item !== slug) : [...current, slug],
      );
      props.onToggleFavoriteSpy?.(slug);
    },
    onHiddenModelsChange: (next, affected) => {
      setHiddenModels(next);
      props.onHiddenModelsChangeSpy?.(next, affected);
    },
  });
}

it("drags a model row upward by its drag handle with real vertical translation and commits the reordered list", async () => {
  const onModelOrderChange = vi.fn();
  await using screen = await render(
    <StatefulSortableModelsSection onModelOrderChangeSpy={onModelOrderChange} />,
  );

  const handleD = screen.container.querySelector<HTMLElement>('[data-model-drag-handle="model-d"]');
  const rowD = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-d"]');
  const rowA = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-a"]');
  expect(handleD).not.toBeNull();
  expect(rowD).not.toBeNull();
  expect(rowA).not.toBeNull();

  let observedTranslateY = 0;
  let observedDraggingAttr: string | null = null;

  await performPointerDrag({
    source: handleD!,
    target: rowA!,
    onMidDrag: () => {
      observedDraggingAttr = rowD!.getAttribute("data-dragging");
      observedTranslateY = readTranslateY(rowD!);
    },
  });

  expect(observedDraggingAttr).toBe("true");
  expect(observedTranslateY).toBeLessThan(-40);
  expect(onModelOrderChange).toHaveBeenCalledWith([
    "model-d",
    "model-a",
    "model-b",
    "model-c",
    "model-e",
  ]);
  expect(rowSlugs(screen.container)).toEqual([
    "model-d",
    "model-a",
    "model-b",
    "model-c",
    "model-e",
  ]);
});

it("drags a model row downward by its drag handle and lands in the target position", async () => {
  const onModelOrderChange = vi.fn();
  await using screen = await render(
    <StatefulSortableModelsSection onModelOrderChangeSpy={onModelOrderChange} />,
  );

  const handleA = screen.container.querySelector<HTMLElement>('[data-model-drag-handle="model-a"]');
  const rowA = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-a"]');
  const rowC = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-c"]');
  expect(handleA).not.toBeNull();
  expect(rowA).not.toBeNull();
  expect(rowC).not.toBeNull();

  let observedTranslateY = 0;
  let observedDraggingAttr: string | null = null;

  await performPointerDrag({
    source: handleA!,
    target: rowC!,
    onMidDrag: () => {
      observedDraggingAttr = rowA!.getAttribute("data-dragging");
      observedTranslateY = readTranslateY(rowA!);
    },
  });

  expect(observedDraggingAttr).toBe("true");
  expect(observedTranslateY).toBeGreaterThan(40);
  expect(onModelOrderChange).toHaveBeenCalledWith([
    "model-b",
    "model-c",
    "model-a",
    "model-d",
    "model-e",
  ]);
  expect(rowSlugs(screen.container)).toEqual([
    "model-b",
    "model-c",
    "model-a",
    "model-d",
    "model-e",
  ]);

  // Whole-row dragging from the row body (outside interactive controls) also reorders smoothly.
  onModelOrderChange.mockClear();
  const rowE = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-e"]');
  const rowELabel = screen.getByText("Model E").element() as HTMLElement;
  const rowB = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-b"]');
  expect(rowE).not.toBeNull();
  expect(rowB).not.toBeNull();

  let wholeRowTranslateY = 0;
  await performPointerDrag({
    source: rowELabel,
    target: rowB!,
    onMidDrag: () => {
      wholeRowTranslateY = readTranslateY(rowE!);
    },
  });

  expect(wholeRowTranslateY).toBeLessThan(-40);
  expect(onModelOrderChange).toHaveBeenCalledWith([
    "model-e",
    "model-b",
    "model-c",
    "model-a",
    "model-d",
  ]);
  expect(rowSlugs(screen.container)).toEqual([
    "model-e",
    "model-b",
    "model-c",
    "model-a",
    "model-d",
  ]);
});

it("reorders within favorites while keeping cross-group and hidden-model drags safe", async () => {
  const onModelOrderChange = vi.fn();
  await using screen = await render(
    <StatefulSortableModelsSection
      initialFavorites={["model-a", "model-b"]}
      initialHidden={["model-e"]}
      onModelOrderChangeSpy={onModelOrderChange}
    />,
  );

  expect(rowSlugs(screen.container)).toEqual([
    "model-a",
    "model-b",
    "model-c",
    "model-d",
    "model-e",
  ]);
  expect(screen.container.querySelector('[data-model-drag-handle="model-e"]')).toBeNull();

  // Reorder inside the favorites group.
  const handleB = screen.container.querySelector<HTMLElement>('[data-model-drag-handle="model-b"]');
  const rowB = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-b"]');
  const rowA = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-a"]');
  expect(handleB).not.toBeNull();
  expect(rowB).not.toBeNull();
  expect(rowA).not.toBeNull();

  let favoriteTranslateY = 0;
  await performPointerDrag({
    source: handleB!,
    target: rowA!,
    onMidDrag: () => {
      favoriteTranslateY = readTranslateY(rowB!);
    },
  });

  expect(favoriteTranslateY).toBeLessThan(-20);
  expect(onModelOrderChange).toHaveBeenCalledWith([
    "model-b",
    "model-a",
    "model-c",
    "model-d",
    "model-e",
  ]);
  expect(rowSlugs(screen.container)).toEqual([
    "model-b",
    "model-a",
    "model-c",
    "model-d",
    "model-e",
  ]);

  // Dragging a favorite row onto a non-favorite visible row must be rejected without corrupting order.
  onModelOrderChange.mockClear();
  const updatedHandleB = screen.container.querySelector<HTMLElement>(
    '[data-model-drag-handle="model-b"]',
  );
  const rowC = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-c"]');
  expect(updatedHandleB).not.toBeNull();
  expect(rowC).not.toBeNull();

  await performPointerDrag({
    source: updatedHandleB!,
    target: rowC!,
  });

  expect(onModelOrderChange).not.toHaveBeenCalled();
  expect(rowSlugs(screen.container)).toEqual([
    "model-b",
    "model-a",
    "model-c",
    "model-d",
    "model-e",
  ]);

  // Dragging a visible row over a hidden row keeps the hidden group intact at the bottom.
  const handleC = screen.container.querySelector<HTMLElement>('[data-model-drag-handle="model-c"]');
  const rowE = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-e"]');
  expect(handleC).not.toBeNull();
  expect(rowE).not.toBeNull();

  await performPointerDrag({
    source: handleC!,
    target: rowE!,
  });

  const finalOrder = rowSlugs(screen.container);
  expect(finalOrder).toHaveLength(5);
  expect(finalOrder.slice(0, 2)).toEqual(["model-b", "model-a"]);
  expect(finalOrder.at(-1)).toBe("model-e");
  expect(new Set(finalOrder)).toEqual(new Set(models.map((model) => model.slug)));
});

it("keeps favorite star, visibility switch, and up/down arrow buttons working without triggering drag", async () => {
  const onModelOrderChange = vi.fn();
  const onToggleFavorite = vi.fn();
  const onHiddenModelsChange = vi.fn();
  await using screen = await render(
    <StatefulSortableModelsSection
      onModelOrderChangeSpy={onModelOrderChange}
      onToggleFavoriteSpy={onToggleFavorite}
      onHiddenModelsChangeSpy={onHiddenModelsChange}
    />,
  );

  // Dragging directly on the star button must not start a row drag.
  const starButton = screen.getByRole("button", { name: "Add Model D to favorites" }).element();
  const rowA = screen.container.querySelector<HTMLElement>('[data-sortable-model="model-a"]');
  expect(rowA).not.toBeNull();
  let draggingDuringControlPointerMove = false;
  await performPointerDrag({
    source: starButton as HTMLElement,
    target: rowA!,
    onMidDrag: () => {
      draggingDuringControlPointerMove =
        screen.container.querySelector('[data-dragging="true"]') !== null;
    },
  });
  expect(draggingDuringControlPointerMove).toBe(false);
  expect(onModelOrderChange).not.toHaveBeenCalled();

  // Clicking star, switch, and move buttons still works normally.
  await screen.getByRole("button", { name: "Add Model B to favorites" }).click();
  expect(onToggleFavorite).toHaveBeenCalledWith("model-b");
  expect(screen.container.querySelector('[data-dragging="true"]')).toBeNull();

  await screen.getByRole("switch", { name: "Show Model C in the model picker" }).click();
  expect(onHiddenModelsChange).toHaveBeenCalledWith(["model-c"], ["model-c"]);
  expect(screen.container.querySelector('[data-dragging="true"]')).toBeNull();

  await screen.getByRole("button", { name: "Move Model D up" }).click();
  expect(onModelOrderChange).toHaveBeenCalledWith([
    "model-b",
    "model-a",
    "model-d",
    "model-c",
    "model-e",
  ]);
  expect(screen.container.querySelector('[data-dragging="true"]')).toBeNull();

  await screen.getByRole("button", { name: "Move Model A down" }).click();
  expect(onModelOrderChange).toHaveBeenLastCalledWith([
    "model-b",
    "model-d",
    "model-a",
    "model-c",
    "model-e",
  ]);
  expect(screen.container.querySelector('[data-dragging="true"]')).toBeNull();
});
