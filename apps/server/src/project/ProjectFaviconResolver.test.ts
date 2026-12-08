import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as PrismuxProjectFileLoader from "./PrismuxProjectFileLoader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(PrismuxProjectFileLoader.layer),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "prismux-project-favicon-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeResolverWithFileSystem = (fileSystem: FileSystem.FileSystem) =>
  ProjectFaviconResolver.make.pipe(
    Effect.provide([Layer.fresh(WorkspacePaths.layer), PrismuxProjectFileLoader.layer]),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );

it.layer(layerTest)("ProjectFaviconResolverLive", (it) => {
  describe("resolvePath", () => {
    it.effect("finds a favicon added after a cached miss once the workspace is invalidated", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;

        // A clone's project exists while its folder is still empty.
        expect(yield* resolver.resolvePath(cwd)).toBeNull();
        yield* writeTextFile(cwd, "favicon.ico", "icon");
        expect(yield* resolver.resolvePath(cwd)).toBeNull();

        yield* resolver.invalidate(cwd);
        expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, "favicon.ico"));
      }),
    );

    it.effect("falls back at once when a cached favicon is deleted", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        expect(yield* resolver.resolvePath(cwd)).not.toBeNull();

        yield* fileSystem.remove(path.join(cwd, "favicon.svg")).pipe(Effect.orDie);

        expect(yield* resolver.resolvePath(cwd)).toBeNull();
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("looks up a missing workspace root once within the negative cache window", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = path.join(yield* makeTempDir, "deleted-project");
        let rootStats = 0;
        const resolver = yield* makeResolverWithFileSystem(
          FileSystem.FileSystem.of({
            ...fileSystem,
            stat: (filePath) => {
              if (filePath === cwd) rootStats += 1;
              return fileSystem.stat(filePath);
            },
          }),
        );

        yield* Effect.exit(resolver.resolvePath(cwd));
        yield* Effect.exit(resolver.resolvePath(cwd));
        expect(rootStats).toBe(1);
      }),
    );

    it.effect("prefers a t3.json iconPath over well-known files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "t3.json", '{ "iconPath": "brand/mark.svg" }');
        yield* writeTextFile(cwd, "brand/mark.svg", "<svg>mark</svg>");
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toBe(path.join(cwd, "brand", "mark.svg"));
      }),
    );

    it.effect("uses a saved project favicon override", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "brand/custom.svg", "<svg>custom</svg>");
        yield* writeTextFile(cwd, "favicon.svg", "<svg>automatic</svg>");

        const resolved = yield* resolver.resolvePath(cwd, "brand/custom.svg");

        expect(resolved).not.toBeNull();
        expect(resolved).toBe(path.join(cwd, "brand", "custom.svg"));
      }),
    );

    it.effect("uses a saved project favicon outside the workspace", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        const pictures = yield* makeTempDir;
        yield* writeTextFile(pictures, "custom.png", "image");
        const externalPath = path.join(pictures, "custom.png");

        const resolved = yield* resolver.resolvePath(cwd, externalPath);

        expect(resolved).toBe(externalPath);
      }),
    );

    it.effect("falls back when a saved override is missing from a checkout", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "favicon.svg", "<svg>automatic</svg>");

        const resolved = yield* resolver.resolvePath(cwd, "brand/missing.svg");

        expect(resolved).not.toBeNull();
        expect(resolved).toContain("favicon.svg");
      }),
    );

    it.effect("ignores invalid t3.json files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "t3.json", "{ not json");
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toContain("favicon.svg");
      }),
    );

    it.effect("does not resolve a t3.json iconPath outside the workspace root", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const parent = yield* makeTempDir;
        const cwd = `${parent}/app`;
        yield* writeTextFile(parent, "secret.svg", "<svg>secret</svg>");
        yield* writeTextFile(cwd, "t3.json", '{ "iconPath": "../secret.svg" }');

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBeNull();
      }),
    );

    it.effect("resolves icon hrefs from project source files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "index.html", '<link rel="icon" href="/brand/logo.svg">');
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");
        yield* writeTextFile(cwd, "web/favicon.png", "flutter");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toBe((yield* Path.Path).join(cwd, "public", "brand", "logo.svg"));

        const flutterCwd = yield* makeTempDir;
        yield* writeTextFile(flutterCwd, "web/favicon.png", "flutter");
        expect(yield* resolver.resolvePath(flutterCwd)).toBe(
          (yield* Path.Path).join(flutterCwd, "web", "favicon.png"),
        );

        const paddedCwd = yield* makeTempDir;
        yield* writeTextFile(
          paddedCwd,
          "index.html",
          '<link rel="icon" href=" brand/custom.svg ">',
        );
        yield* writeTextFile(paddedCwd, "brand/custom.svg", "<svg>custom</svg>");
        expect(yield* resolver.resolvePath(paddedCwd)).toBe(
          (yield* Path.Path).join(paddedCwd, "brand", "custom.svg"),
        );
      }),
    );

    it.effect("skips source metadata beyond the favicon scan limit", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          "index.html",
          `<!-- ${" ".repeat(128 * 1024)} --><link rel="icon" href="/brand/logo.svg">`,
        );
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");

        expect(yield* resolver.resolvePath(cwd)).toBeNull();
      }),
    );

    it.effect("resolves icon hrefs from object-literal route metadata", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          "src/routes/__root.tsx",
          `export const Route = createRootRoute({
  head: () => ({
    links: [
      { rel: "stylesheet", href: "/app.css" },
      { rel: "icon", href: "/brand/logo.svg" },
    ],
  }),
});`,
        );
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toBe((yield* Path.Path).join(cwd, "public", "brand", "logo.svg"));
      }),
    );

    // regression: #5538 favicon resolution pinned the event loop
    it.effect("skips icon metadata without an href and keeps scanning", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          "src/root.tsx",
          `const links = [{ rel: "icon" }, { rel: "icon", href: "/brand/logo.svg" }];`,
        );
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toBe((yield* Path.Path).join(cwd, "public", "brand", "logo.svg"));
      }),
    );

    it.effect("returns a found favicon without waiting for lower-ranked probes", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "favicon.svg", "<svg>root</svg>");
        const stuckPath = path.join(cwd, "favicon.ico");
        const resolver = yield* makeResolverWithFileSystem(
          FileSystem.FileSystem.of({
            ...fileSystem,
            stat: (filePath) => (filePath === stuckPath ? Effect.never : fileSystem.stat(filePath)),
          }),
        );

        expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, "favicon.svg"));
      }),
    );

    it.effect("skips icon metadata paths outside the workspace", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "index.html", '<link rel="icon" href="../../secret.svg">');

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBeNull();
      }),
    );

    it.effect("prefers prismux.json iconPath over well-known files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "prismux.json", '{ "iconPath": "brand/prismux.svg" }');
        yield* writeTextFile(cwd, "brand/prismux.svg", "<svg>prismux</svg>");
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, "brand", "prismux.svg"));
      }),
    );

    it.effect("resolves extended L2 root and framework icon candidates", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;

        const cases = [
          "logo.png",
          "icon.svg",
          "apple-touch-icon.png",
          "android-chrome-512x512.png",
          "static/favicon.svg",
          "build/icon.png",
          "resources/icon.png",
          "src-tauri/icons/128x128.png",
          "images/logo.svg",
          "img/icon.webp",
          ".github/logo.png",
          "docs/public/favicon.svg",
        ] as const;

        for (const relativePath of cases) {
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, relativePath, "icon");
          expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, ...relativePath.split("/")));
        }
      }),
    );

    it.effect(
      "demotes untracked .idea/icon.svg below all committed repo assets for cross-machine consistency",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;

          // L2 committed root logo wins over .idea/icon.svg
          const rootLogoCwd = yield* makeTempDir;
          yield* writeTextFile(rootLogoCwd, ".idea/icon.svg", "<svg>idea</svg>");
          yield* writeTextFile(rootLogoCwd, "logo.png", "png");
          expect(yield* resolver.resolvePath(rootLogoCwd)).toBe(path.join(rootLogoCwd, "logo.png"));

          // L4 monorepo apps/web/public/favicon.ico wins over .idea/icon.svg
          const monoCwd = yield* makeTempDir;
          yield* writeTextFile(monoCwd, ".idea/icon.svg", "<svg>idea</svg>");
          yield* writeTextFile(monoCwd, "apps/web/public/favicon.ico", "ico");
          expect(yield* resolver.resolvePath(monoCwd)).toBe(
            path.join(monoCwd, "apps", "web", "public", "favicon.ico"),
          );

          // L5 README local logo wins over .idea/icon.svg
          const readmeCwd = yield* makeTempDir;
          yield* writeTextFile(readmeCwd, ".idea/icon.svg", "<svg>idea</svg>");
          yield* writeTextFile(readmeCwd, "README.md", "# Repo\n![Brand](./media/mark.png)\n");
          yield* writeTextFile(readmeCwd, "media/mark.png", "png");
          expect(yield* resolver.resolvePath(readmeCwd)).toBe(
            path.join(readmeCwd, "media", "mark.png"),
          );

          // Only when no repo asset exists does .idea/icon.svg act as final fallback
          const ideaOnlyCwd = yield* makeTempDir;
          yield* writeTextFile(ideaOnlyCwd, ".idea/icon.svg", "<svg>idea</svg>");
          expect(yield* resolver.resolvePath(ideaOnlyCwd)).toBe(
            path.join(ideaOnlyCwd, ".idea", "icon.svg"),
          );
        }),
    );

    it.effect(
      "tries all HTML link icon candidates and cleans template variables, query, and hash",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(
            cwd,
            "index.html",
            [
              '<link rel="icon" href="https://cdn.example.com/favicon.ico">',
              '<link rel="icon" href="/missing.svg">',
              '<link rel="apple-touch-icon" href="%PUBLIC_URL%/brand/touch.png?v=42#top">',
            ].join("\n"),
          );
          yield* writeTextFile(cwd, "public/brand/touch.png", "png");

          expect(yield* resolver.resolvePath(cwd)).toBe(
            path.join(cwd, "public", "brand", "touch.png"),
          );
        }),
    );

    it.effect(
      "resolves monorepo subdirectory HTML, manifest, package.json, and tauri.conf.json icons",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;

          // 1. Subdirectory index.html resolved relative to dirname(sourceFile)/public/
          const htmlCwd = yield* makeTempDir;
          yield* writeTextFile(
            htmlCwd,
            "apps/web/index.html",
            '<link rel="mask-icon" href="%BASE_URL%/./custom/mark.svg?v=1">',
          );
          yield* writeTextFile(htmlCwd, "apps/web/public/custom/mark.svg", "<svg>web</svg>");
          expect(yield* resolver.resolvePath(htmlCwd)).toBe(
            path.join(htmlCwd, "apps", "web", "public", "custom", "mark.svg"),
          );

          // 2. manifest.webmanifest preferring highest resolution icon
          const manifestCwd = yield* makeTempDir;
          yield* writeTextFile(
            manifestCwd,
            "client/manifest.webmanifest",
            JSON.stringify({
              icons: [
                { src: "./small-32.png", sizes: "32x32" },
                { src: "./large-512.png", sizes: "512x512" },
              ],
            }),
          );
          yield* writeTextFile(manifestCwd, "client/small-32.png", "png32");
          yield* writeTextFile(manifestCwd, "client/large-512.png", "png512");
          expect(yield* resolver.resolvePath(manifestCwd)).toBe(
            path.join(manifestCwd, "client", "large-512.png"),
          );

          // 3. package.json build.icon (including extensionless electron-builder prefix)
          const pkgCwd = yield* makeTempDir;
          yield* writeTextFile(
            pkgCwd,
            "package.json",
            JSON.stringify({ name: "demo", build: { icon: "packaging/app-mark" } }),
          );
          yield* writeTextFile(pkgCwd, "packaging/app-mark.png", "png");
          expect(yield* resolver.resolvePath(pkgCwd)).toBe(
            path.join(pkgCwd, "packaging", "app-mark.png"),
          );

          // 4. src-tauri/tauri.conf.json bundle.icon array preferring .png over .ico
          const tauriCwd = yield* makeTempDir;
          yield* writeTextFile(
            tauriCwd,
            "src-tauri/tauri.conf.json",
            JSON.stringify({
              bundle: { icon: ["custom/tray.ico", "custom/main.png"] },
            }),
          );
          yield* writeTextFile(tauriCwd, "src-tauri/custom/tray.ico", "ico");
          yield* writeTextFile(tauriCwd, "src-tauri/custom/main.png", "png");
          expect(yield* resolver.resolvePath(tauriCwd)).toBe(
            path.join(tauriCwd, "src-tauri", "custom", "main.png"),
          );
        }),
    );

    it.effect(
      "performs bounded deterministic L4 shallow scan and excludes build/vendor directories",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;

          // Excluded directories must be ignored even if they contain high-priority .svg logos
          yield* writeTextFile(cwd, "assets/dist/logo.svg", "<svg>dist</svg>");
          yield* writeTextFile(cwd, "assets/node_modules/logo.svg", "<svg>nm</svg>");
          yield* writeTextFile(cwd, "assets/.work/logo.svg", "<svg>work</svg>");
          // Depth 3 must be ignored (depth <= 2)
          yield* writeTextFile(cwd, "assets/a/b/c/logo.svg", "<svg>deep</svg>");
          // Valid depth-1 candidates: .svg beats .png, lexicographical tie-break
          yield* writeTextFile(cwd, "assets/prismux/zeta-icon.png", "png");
          yield* writeTextFile(cwd, "assets/prismux/beta-logo.svg", "<svg>beta</svg>");
          yield* writeTextFile(cwd, "assets/prismux/alpha-logo.svg", "<svg>alpha</svg>");

          expect(yield* resolver.resolvePath(cwd)).toBe(
            path.join(cwd, "assets", "prismux", "alpha-logo.svg"),
          );

          // Also scans apps/*/{public,resources,build,assets}
          const desktopMonoCwd = yield* makeTempDir;
          yield* writeTextFile(desktopMonoCwd, "apps/desktop/resources/app-icon.png", "png");
          expect(yield* resolver.resolvePath(desktopMonoCwd)).toBe(
            path.join(desktopMonoCwd, "apps", "desktop", "resources", "app-icon.png"),
          );
        }),
    );

    it.effect(
      "falls back to README.md local logo while filtering external URLs, badges, and screenshots",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(
            cwd,
            "README.md",
            [
              "# Demo Project",
              "![CI](https://img.shields.io/badge/ci-pass-green.svg)",
              "![Badge](./media/ci-badge.svg)",
              "![App Screenshot](./media/app-screenshot.png)",
              "![Live Demo](./media/live-demo.png)",
              "![Escaped](../outside-logo.png)",
              '<img src="./media/hero-mark.png" alt="Acme Brand" width="128" />',
            ].join("\n"),
          );
          yield* writeTextFile(cwd, "media/ci-badge.svg", "<svg>badge</svg>");
          yield* writeTextFile(cwd, "media/app-screenshot.png", "screenshot");
          yield* writeTextFile(cwd, "media/live-demo.png", "demo");
          yield* writeTextFile(cwd, "media/hero-mark.png", "mark");

          expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, "media", "hero-mark.png"));
        }),
    );

    it.effect(
      "coalesces concurrent in-flight resolves and respects shortened negative cache TTL",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          let readDirCount = 0;

          const resolver = yield* makeResolverWithFileSystem(
            FileSystem.FileSystem.of({
              ...fileSystem,
              readDirectory: (dirPath, options) => {
                if (dirPath === cwd) readDirCount += 1;
                return fileSystem.readDirectory(dirPath, options);
              },
            }),
          );

          // 8 concurrent resolves on the same workspace coalesce into a single scan
          const results = yield* Effect.all(
            Array.from({ length: 8 }, () => resolver.resolvePath(cwd)),
            { concurrency: "unbounded" },
          );
          expect(results).toEqual(Array.from({ length: 8 }, () => null));
          expect(readDirCount).toBe(1);

          // Writing a favicon stays negatively cached momentarily, then auto-recovers after shortened TTL (~10s)
          yield* writeTextFile(cwd, "logo.svg", "<svg>cloned</svg>");
          expect(yield* resolver.resolvePath(cwd)).toBeNull();

          yield* TestClock.adjust("11 seconds");
          expect(yield* resolver.resolvePath(cwd)).toBe(path.join(cwd, "logo.svg"));
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("bounds total disk stat/readdir operations on large workspaces without icons", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;

        // Populate many subdirectories and excluded heavy folders with no matching icons.
        for (let i = 0; i < 30; i += 1) {
          yield* writeTextFile(
            cwd,
            `apps/service-${String(i).padStart(2, "0")}/src/index.ts`,
            "export {}",
          );
        }
        yield* writeTextFile(cwd, "assets/node_modules/pkg/icon.svg", "<svg>ignored</svg>");
        yield* writeTextFile(cwd, "assets/dist/logo.svg", "<svg>ignored</svg>");

        let totalFsCalls = 0;
        const resolver = yield* makeResolverWithFileSystem(
          FileSystem.FileSystem.of({
            ...fileSystem,
            stat: (filePath) => {
              totalFsCalls += 1;
              return fileSystem.stat(filePath);
            },
            readDirectory: (dirPath, options) => {
              totalFsCalls += 1;
              return fileSystem.readDirectory(dirPath, options);
            },
          }),
        );

        expect(yield* resolver.resolvePath(cwd)).toBeNull();
        // Strictly bounded well below the budget cap even with 30 apps/* directories.
        expect(totalFsCalls).toBeLessThanOrEqual(210);
      }),
    );

    it.effect(
      "resolves app/src-tauri/tauri.conf.json icon instead of falling through to README language buttons",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;

          yield* writeTextFile(
            cwd,
            "README.md",
            [
              '<p><a href="README.md"><img src="assets/readme/key-zh-zh-light-v242.png" alt="中文" height="40"></a></p>',
              '<img src="assets/readme/hero-zh-light-v242.png" alt="Hero">',
            ].join("\n"),
          );
          yield* writeTextFile(cwd, "assets/readme/key-zh-zh-light-v242.png", "zh-btn");
          yield* writeTextFile(cwd, "assets/readme/hero-zh-light-v242.png", "hero");
          yield* writeTextFile(
            cwd,
            "app/src-tauri/tauri.conf.json",
            JSON.stringify({
              bundle: { icon: ["icons/FISH-Dock-Windows.ico", "icons/fish-dock.png"] },
            }),
          );
          yield* writeTextFile(cwd, "app/src-tauri/icons/FISH-Dock-Windows.ico", "ico");
          yield* writeTextFile(cwd, "app/src-tauri/icons/fish-dock.png", "png");

          expect(yield* resolver.resolvePath(cwd)).toBe(
            path.join(cwd, "app", "src-tauri", "icons", "fish-dock.png"),
          );
        }),
    );

    it.effect(
      "resolves assets/brand icons cleanly and ignores README pixel chrome buttons/banners",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const path = yield* Path.Path;

          // 1. Plugin repo with canonical assets/brand/icon.png beats README chrome
          const brandCwd = yield* makeTempDir;
          yield* writeTextFile(
            brandCwd,
            "README.md",
            '<p><img src="assets/readme/key-zh-zh-light.png" alt="中文"></p>',
          );
          yield* writeTextFile(brandCwd, "assets/readme/key-zh-zh-light.png", "zh-btn");
          yield* writeTextFile(brandCwd, "assets/brand/icon.png", "brand-icon");
          expect(yield* resolver.resolvePath(brandCwd)).toBe(
            path.join(brandCwd, "assets", "brand", "icon.png"),
          );

          // 2. Repo with only README chrome (language keys, hero banners, stats, section headers, QQ QR) returns null rather than grabbing "中文"
          const chromeOnlyCwd = yield* makeTempDir;
          yield* writeTextFile(
            chromeOnlyCwd,
            "README.md",
            [
              '<img src="assets/readme/key-zh-zh-light.png" alt="中文">',
              '<img src="assets/readme/key-en-zh-light.png" alt="English">',
              '<img src="assets/readme/config-hero-zh-light.png" alt="Hero">',
              '<img src="assets/readme/config-stat-version-zh-light.png" alt="Version">',
              '<img src="assets/readme/section-intro-light.png" alt="Intro">',
              '<img src="assets/readme/join-qq-light.jpg" alt="QQ">',
            ].join("\n"),
          );
          yield* writeTextFile(chromeOnlyCwd, "assets/readme/key-zh-zh-light.png", "zh-btn");
          yield* writeTextFile(chromeOnlyCwd, "assets/readme/key-en-zh-light.png", "en-btn");
          yield* writeTextFile(chromeOnlyCwd, "assets/readme/config-hero-zh-light.png", "hero");
          yield* writeTextFile(
            chromeOnlyCwd,
            "assets/readme/config-stat-version-zh-light.png",
            "stat",
          );
          yield* writeTextFile(chromeOnlyCwd, "assets/readme/section-intro-light.png", "sec");
          yield* writeTextFile(chromeOnlyCwd, "assets/readme/join-qq-light.jpg", "qq");
          expect(yield* resolver.resolvePath(chromeOnlyCwd)).toBeNull();
        }),
    );
  });
});
