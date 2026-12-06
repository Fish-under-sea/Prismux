import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      results[name] = [
        yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        ),
        event.returnValue,
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret"],
      appSubframe: ["rejected", undefined],
      previewGuest: ["rejected", undefined],
    });
  }),
);

it.effect(
  "batches multiple sync channels via getPreloadBootstrapSync for trusted sender only",
  () =>
    Effect.gen(function* () {
      const mainFrame = {};
      const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(
          DesktopIpc.layer({
            removeHandler: () => undefined,
            handle: () => undefined,
            removeAllListeners: (channel) => void sync.delete(channel),
            on: (channel, listener) => void sync.set(channel, listener),
          }).pipe(
            Layer.provide(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome({
                  webContents: { id: 1, mainFrame },
                } as unknown as Electron.BrowserWindow),
              }),
            ),
          ),
        ),
      );
      yield* ipc.handleSync({ channel: "desktop:one", handler: () => Effect.succeed("alpha") });
      yield* ipc.handleSync({ channel: "desktop:two", handler: () => Effect.succeed(42) });

      const batchListener = sync.get(DesktopIpc.GET_PRELOAD_BOOTSTRAP_SYNC_CHANNEL);
      assert.isDefined(batchListener);

      const trustedEvent = {
        sender: { id: 1 },
        senderFrame: mainFrame,
        returnValue: "unset" as unknown,
      };
      batchListener!(trustedEvent, ["desktop:one", "desktop:two", "desktop:missing"]);
      assert.deepEqual(trustedEvent.returnValue, {
        "desktop:one": "alpha",
        "desktop:two": 42,
      });

      const untrustedEvent = {
        sender: { id: 2 },
        senderFrame: {},
        returnValue: "unset" as unknown,
      };
      batchListener!(untrustedEvent, ["desktop:one"]);
      assert.isUndefined(untrustedEvent.returnValue);
    }),
);
