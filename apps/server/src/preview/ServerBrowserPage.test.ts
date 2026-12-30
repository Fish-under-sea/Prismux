import * as NodeVM from "node:vm";

import { PreviewAutomationEvaluateInput } from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { SessionControl } from "./SessionControl.ts";

const decodeEvaluateInput = Schema.decodeUnknownSync(PreviewAutomationEvaluateInput);

describe("JPEG screenshot dimensions", () => {
  const encode = (bytes: number[]) => Buffer.from(bytes).toString("base64");
  const frame = [0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 24, 0, 32];

  it("reads valid dimensions and rejects invalid or incomplete frames", () => {
    expect(ServerBrowserPage.jpegSize(encode(frame))).toEqual({ width: 32, height: 24 });
    for (const bytes of [
      [],
      [0xff, 0xd8, 0xff, 0xe1, 0, 20, 1],
      frame.slice(0, -1),
      [...frame.slice(0, 7), 0, 0, 0, 32],
      [...frame.slice(0, 9), 0, 0],
    ]) {
      expect(() => ServerBrowserPage.jpegSize(encode(bytes))).toThrow("Invalid JPEG screenshot.");
    }
  });
});

describe("snapshot deadline diagnostics", () => {
  const never = () => new Promise<never>(() => {});
  const stalledSnapshot = async (options: {
    readonly stalled?: "metrics";
    readonly page?: Partial<Record<keyof Page, unknown>>;
    readonly advanceMs: number;
  }) => {
    vi.useFakeTimers();
    try {
      const frame = {};
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => frame,
        frames: () => [frame],
        on: () => {},
        evaluate: async () => ({
          url: "about:blank",
          title: "",
          loading: false,
          visibleText: "",
        }),
        ariaSnapshot: async () => "",
        ...options.page,
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (options.stalled === "metrics") return never();
          if (method === "Page.captureScreenshot") return { data: "" };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      const captured = ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: options.stalled === "metrics" ? "display" : 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(options.advanceMs);
      return await captured;
    } finally {
      vi.useRealTimers();
    }
  };

  it("identifies a stalled metrics read", async () => {
    expect(await stalledSnapshot({ stalled: "metrics", advanceMs: 10_000 })).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000, pendingStages: ["metrics"] },
    });
  });

  it("keeps an accessibility tree that hit its own timeout", async () => {
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    const captured = await stalledSnapshot({
      page: { ariaSnapshot: () => Promise.reject(timedOut) },
      advanceMs: 0,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000 },
    });
    expect((captured as ServerBrowserPage.ServerBrowserOperationError).detail).toMatchObject({
      pendingStages: expect.arrayContaining(["accessibility tree"]),
    });
  });

  it("omits a timed-out stage after it succeeds on retry", async () => {
    let attempts = 0;
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    expect(
      await stalledSnapshot({
        page: {
          evaluate: never,
          ariaSnapshot: async () => {
            if (attempts++ === 0) throw timedOut;
            return "";
          },
        },
        advanceMs: 10_000,
      }),
    ).toMatchObject({ detail: { timeoutMs: 10_000, pendingStages: ["page state"] } });
  });

  it.each(["elementHandle", "contentFrame"] as const)(
    "identifies stalled iframe %s lookup",
    async (stage) => {
      const main = {};
      const child = { evaluate: never, parentFrame: () => main };
      const captured = await stalledSnapshot({
        page: {
          mainFrame: () => main,
          frames: () => [main, child],
          context: () => ({
            newCDPSession: () =>
              Promise.reject(new Error("Only this preview tab's page can be attached")),
          }),
          ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
          locator: () => ({
            elementHandle:
              stage === "elementHandle" ? never : async () => ({ contentFrame: never }),
          }),
        },
        advanceMs: 10_000,
      });
      expect(captured).toMatchObject({
        detail: { timeoutMs: 10_000, pendingStages: expect.arrayContaining(["frames"]) },
      });
    },
  );

  it("reports a frame that didn't answer as the frame's own timeout", async () => {
    const main = {};
    // A desktop tab refuses frame sessions, so the frame is read in its own world.
    const child = { evaluate: never, parentFrame: () => main };
    const captured = await stalledSnapshot({
      page: {
        mainFrame: () => main,
        frames: () => [main, child],
        context: () => ({
          newCDPSession: () =>
            Promise.reject(new Error("Only this preview tab's page can be attached")),
        }),
        ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
        locator: () => ({
          elementHandle: async () => ({ contentFrame: async () => child, dispose: async () => {} }),
        }),
      },
      // Both attempts wait out the frame; neither reaches the capture deadline.
      advanceMs: 2_000,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 1_000, pendingStages: ["frames"] },
    });
  });
});

describe("server browser capture deadlines", () => {
  it("releases control after an unanswered capture and ignores its late reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const captured = Promise.withResolvers<{ data: string }>();
      const send = vi.fn(async (method: string) =>
        method === "Page.captureScreenshot"
          ? captured.promise
          : { result: { value: "still responsive" } },
      );
      const cdp = { send } as unknown as CDPSession;
      const control = new SessionControl("agent");
      let outcome: unknown;
      const capture = control
        .agent("agent", () => ServerBrowserPage.captureViewport(cdp, { format: "png" }))
        .catch((cause: unknown) => {
          outcome = cause;
        });
      const evaluation = control.agent("agent", () =>
        ServerBrowserPage.evaluate(cdp, { expression: "document.title" }, 1_000),
      );

      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("not producing screenshot frames"),
      });
      await capture;
      expect(await evaluation).toBe("still responsive");
      expect(vi.getTimerCount()).toBe(0);

      captured.resolve({ data: "late-frame" });
      await captured.promise;
      expect(outcome).toBeInstanceOf(ServerBrowserPage.ServerBrowserOperationError);
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Page.captureScreenshot",
        "Runtime.evaluate",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser element refs", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let cdp: CDPSession;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
  });
  afterEach(async () => {
    await context.close();
  });

  const takeSnapshot = () =>
    ServerBrowserPage.snapshot({
      page,
      cdp,
      renderScale: 1,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });
  const locators = (tree: unknown) => {
    expect(typeof tree).toBe("string");
    return Array.from(
      String(tree).matchAll(/\[ref=([^\]]+)\]/g),
      (match) => `aria-ref=${match[1]}`,
    );
  };
  const buttonLocator = (tree: unknown, name: string) => {
    const line = String(tree)
      .split("\n")
      .find((line) => line.includes(`button "${name}"`));
    const locator = locators(line)[0];
    expect(locator).toBeDefined();
    return locator!;
  };
  const repeatedRows = `<ul>${Array.from({ length: 5 }, (_, i) => `<li>row ${i + 1}<button data-testid="delete-row" onclick="this.parentElement.remove()">delete</button></li>`).join("")}</ul>`;

  it("先发快照测量较慢时，不撤销后发快照已返回的引用", async () => {
    await page.setContent('<button onclick="this.textContent=1">前进</button>');
    const measuring = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const delayed = {
      send: async (method: string, params?: unknown) => {
        if (method === "Page.getLayoutMetrics") {
          measuring.resolve();
          await resume.promise;
        }
        return Reflect.apply(cdp.send, cdp, [method, params]);
      },
    } as unknown as CDPSession;
    const first = ServerBrowserPage.snapshotMetadata({
      page,
      cdp: delayed,
      renderScale: 1,
      viewportOnly: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    }).then(
      () => "ok",
      () => "stale",
    );
    await measuring.promise;
    const latest = await takeSnapshot().finally(() => resume.resolve());
    const locator = buttonLocator(latest.accessibilityTree, "前进");
    const outcome = await first;
    await ServerBrowserPage.click(page, { locator, timeoutMs: 1_000 });
    expect(await page.locator("button").textContent()).toBe("1");
    expect(outcome).toBe("stale");
  });

  it("元素滚动超过步骤预算后，不对稍后出现的目标补发输入", async () => {
    await page.setContent("<main></main>");
    const operation = ServerBrowserPage.scroll(page, {
      locator: "#later",
      deltaY: 80,
      timeoutMs: 65,
    });
    const result = operation.then(
      () => "sent",
      (error: Error) => error.name,
    );
    await page.evaluate(`new Promise(resolve => setTimeout(() => {
      document.body.innerHTML = '<div id="later" style="height:32px;overflow:auto"><div style="height:512px"></div></div>';
      resolve();
    }, 200))`);
    expect(await result).toBe("TimeoutError");
    expect(await page.locator("#later").evaluate((el) => el.scrollTop)).toBe(0);
  });

  describe("视口快照", () => {
    const input = () => ({
      page,
      cdp,
      renderScale: 1,
      viewportOnly: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });

    it("在长页中段先按当前视口筛选，再截断和登记可点击的引用", async () => {
      await page.setViewportSize({ width: 480, height: 240 });
      await page.setContent(
        Array.from(
          { length: 700 },
          (_, i) => `<section><p>第 ${i} 段正文，前后文很长，页面存在许多相似的操作按钮。</p>
            <button onclick="document.title = this.textContent">提交 ${i}</button></section>`,
        ).join(""),
      );
      await page.evaluate("document.querySelectorAll('section')[580].scrollIntoView()");
      const full = await takeSnapshot();
      expect(full.visibleText.startsWith("第 0 段正文")).toBe(true);
      expect(String(full.accessibilityTree).includes("提交 580")).toBe(false);

      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText.includes("第 580 段正文")).toBe(true);
      expect(current.visibleText).not.toMatch(/第 (?:0|699) 段正文/);
      expect(current.accessibilityTree).not.toMatch(/提交 (?:0|699)"/);
      const locator = buttonLocator(current.accessibilityTree, "提交 580");
      await ServerBrowserPage.click(page, { locator, timeoutMs: 1_000 });
      expect(await page.title()).toBe("提交 580");

      await page.evaluate("scrollTo(0, 0)");
      const top = await ServerBrowserPage.snapshot(input());
      expect(top.screenshot).toMatchObject({ width: 480, height: 240, mimeType: "image/png" });
      expect(top.visibleText).not.toContain("第 580 段正文");
      const topRef = buttonLocator(top.accessibilityTree, "提交 0");
      // 同一代号下也不能凭页外节点的原生编号拼出可用引用。
      const forged = topRef.replace(/e\d+$/, locator.match(/e\d+$/)![0]);
      await expect(
        ServerBrowserPage.click(page, { locator: forged, timeoutMs: 500 }),
      ).rejects.toMatchObject({ detail: { staleRef: true } });
    });

    it("保留跨边界控件、Shadow DOM、可见子页及状态，排除屏外子页与横向溢出", async () => {
      await page.setViewportSize({ width: 460, height: 320 });
      await page.setContent(`
        <style>body {margin:0} iframe {display:block; border:0; width:300px; height:90px}</style>
        <iframe srcdoc="<button>屏外子页</button>"></iframe>
        <div style="height:1000px"><button style="position:fixed;right:-5px;top:10px">边缘</button></div>
        <main>
          <div id="host"></div>
          <label><input type="checkbox" checked>同意</label>
          <select><option>旧选项</option><option selected>已选项</option></select>
          <button disabled aria-pressed="true">锁定</button>
          <button style="position:absolute;left:600px">横向屏外</button>
          <iframe id="child" srcdoc="<p>子页正文</p><button onclick='this.disabled=true'>子页提交</button>
            <div style='height:400px'></div><button>子页底部</button>"></iframe>
        </main>
        <div style="height:1000px"></div>
        <script>host.attachShadow({mode:"open"}).innerHTML =
          '<span>影子正文</span><button aria-expanded="true" onclick="this.disabled=true">影子提交</button>'</script>`);
      await page.frameLocator("#child").getByRole("button", { name: "子页提交" }).waitFor();
      await page.evaluate("document.querySelector('main').scrollIntoView()");
      const { accessibilityTree: tree, visibleText } =
        await ServerBrowserPage.snapshotMetadata(input());
      expect(visibleText).toContain("影子正文");
      expect(visibleText).toContain("子页正文");
      expect(`${visibleText}\n${tree}`).not.toMatch(/屏外子页|横向屏外|子页底部/);
      expect(tree).toContain('button "边缘"');
      expect(tree).toContain('checkbox "同意" [checked]');
      expect(tree).toContain('option "已选项" [selected]');
      expect(tree).toContain('button "锁定" [disabled] [pressed]');
      expect(tree).toContain('button "影子提交" [expanded]');
      for (const name of ["影子提交", "子页提交"]) {
        await ServerBrowserPage.click(page, {
          locator: buttonLocator(tree, name),
          timeoutMs: 1_000,
        });
      }
      expect(await page.getByRole("button", { name: "影子提交" }).isDisabled()).toBe(true);
      expect(
        await page.frameLocator("#child").getByRole("button", { name: "子页提交" }).isDisabled(),
      ).toBe(true);
    });

    it("先对全页密码与链接脱敏，长段落不挤掉当前视口的操作引用", async () => {
      await page.setViewportSize({ width: 480, height: 240 });
      await page.setContent(`
        <input type="password" value="offscreen-secret">
        <input type="password" value="data">
        <div>页首原文${"前文".repeat(13_500)}末段标记 offscreen-secret</div>
        <a href="da&#9;ta:text/plain,PAYLOAD">下载</a>
        <button aria-label="操作: 完成" onclick="document.title='完成'">完成</button>`);
      await page.evaluate("scrollTo(0, document.body.scrollHeight)");
      const { accessibilityTree: tree, visibleText } =
        await ServerBrowserPage.snapshotMetadata(input());
      expect(visibleText.includes("末段标记 ••••••••")).toBe(true);
      expect(`${visibleText}\n${tree}`).not.toMatch(/页首原文|offscreen-secret|PAYLOAD/);
      expect(tree).toContain("/url: ••••••••:text/plain,…");
      await ServerBrowserPage.click(page, {
        locator: buttonLocator(tree, "操作: 完成"),
        timeoutMs: 1_000,
      });
      expect(await page.title()).toBe("完成");
    });

    it("内层滚动时只登记与裁剪区域相交的控件，包括被折叠掉的滚动容器", async () => {
      await page.setViewportSize({ width: 540, height: 360 });
      await page.setContent(`
        <style>
          body {margin:0} .pane {margin-top:150px;width:250px;height:100px;overflow:auto}
          article {height:55px}
        </style>
        <div class="pane"><section>
          ${Array.from({ length: 5 }, (_, i) => `<article><button>区域 ${i}</button></article>`).join("")}
        </section></div>`);
      await page.evaluate("document.querySelector('.pane').scrollTop = 110");
      const { accessibilityTree: tree, visibleText } =
        await ServerBrowserPage.snapshotMetadata(input());
      expect(visibleText).toBe("区域 2\n区域 3");
      expect(tree).not.toMatch(/区域 [014]/);
      for (const index of [2, 3]) expect(buttonLocator(tree, `区域 ${index}`)).toBeDefined();
    });

    it.each(["同源", "跨域"])("%s 子页的滚动容器只暴露当前可见的文字与引用", async (origin) => {
      const body = `<style>
        body {margin:0} main {height:40px;overflow:auto} button {display:block;height:21px}
        </style><main><button>上方操作</button><div style="height:90px"></div>
        <button onclick="this.disabled=true">下方操作</button></main>`;
      const url = "https://child.test/pane";
      await page.route(url, (route) =>
        route.fulfill({ contentType: "text/html; charset=utf-8", body }),
      );
      await page.setContent(
        origin === "同源" ? `<iframe srcdoc='${body}'></iframe>` : `<iframe src="${url}"></iframe>`,
      );
      const child = page.frameLocator("iframe");
      const pane = child.locator("main");
      expect(await pane.evaluate((el) => el.getBoundingClientRect().bottom)).toBe(40);
      expect(
        await child
          .getByRole("button")
          .last()
          .evaluate((el) => el.getBoundingClientRect().top),
      ).toBe(111);

      const top = await ServerBrowserPage.snapshotMetadata(input());
      expect(`${top.visibleText}\n${top.accessibilityTree}`).not.toContain("下方操作");
      expect(top.visibleText).toContain("上方操作");
      const first = buttonLocator(top.accessibilityTree, "上方操作");
      await pane.evaluate((el) => (el.scrollTop = el.scrollHeight));
      const bottom = await ServerBrowserPage.snapshotMetadata(input());
      expect(`${bottom.visibleText}\n${bottom.accessibilityTree}`).not.toContain("上方操作");
      expect(bottom.visibleText).toContain("下方操作");
      const last = buttonLocator(bottom.accessibilityTree, "下方操作");
      const forged = last.replace(/f\d+e\d+$/, first.match(/f\d+e\d+$/)![0]);
      await expect(
        ServerBrowserPage.click(page, { locator: forged, timeoutMs: 500 }),
      ).rejects.toMatchObject({ detail: { staleRef: true } });
      await ServerBrowserPage.click(page, { locator: last, timeoutMs: 1_000 });
      expect(await child.getByRole("button").last().isDisabled()).toBe(true);
    });

    it("跨域嵌套子页按外层滚动区的内边缘裁切，保留可见的 Shadow DOM 引用", async () => {
      await page.route("https://inner.test/", (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<body style="margin:0"><div id="host"></div><script>
            host.attachShadow({mode:"open"}).innerHTML =
              '<style>button{display:block;height:24px}</style>' +
              '<button onclick="this.disabled=true">影子可见</button><button>边框后方</button>';
            Element.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 1, 1);
          </script>`,
        }),
      );
      await page.setContent(`
        <style>body{margin:0} main{height:32px;overflow:auto;border:10px solid}</style>
        <main><iframe style="display:block;border:3px solid;padding:2px" srcdoc='
          <body style="margin:0"><iframe style="display:block;border:3px solid"
            src="https://inner.test/"></iframe>'></iframe></main>`);
      const child = page.frameLocator("iframe").frameLocator("iframe");
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText).toBe("影子可见");
      expect(current.accessibilityTree).not.toContain("边框后方");
      await ServerBrowserPage.click(page, {
        locator: buttonLocator(current.accessibilityTree, "影子可见"),
        timeoutMs: 1_000,
      });
      expect(await child.getByRole("button").first().isDisabled()).toBe(true);
    });

    it("同坐标的子页与同名控件不共用可见性，页面伪造的引用无效", async () => {
      await page.setContent(`
        <style>
          body{margin:0} section{height:20px;overflow:hidden}
          iframe{display:block;position:relative;top:60px;border:0} #shown{position:absolute;left:0}
        </style>
        <section><iframe srcdoc="<button style='width:120px'>隐藏子页</button>"></iframe></section>
        <iframe id="shown" srcdoc="<style>button{display:block;width:120px;height:23px}</style>
          <button>真实子页</button><div style='height:16px;overflow:hidden'>
          <div style='height:16px'></div><button>同名</button></div>
          <button onclick='this.disabled=true'>同名</button>"></iframe>`);
      const child = page.frameLocator("#shown");
      await child.getByRole("button").evaluateAll((buttons) => {
        for (const button of buttons) {
          Object.assign(button, {
            _ariaRef: { ref: "f999e99", role: "button", name: button.textContent },
          });
        }
      });
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(`${current.visibleText}\n${current.accessibilityTree}`).not.toMatch(
        /隐藏子页|f999e99/,
      );
      expect(current.accessibilityTree).toContain('button "真实子页"');
      expect(String(current.accessibilityTree).match(/button "同名"/g)).toHaveLength(1);
      await ServerBrowserPage.click(page, {
        locator: buttonLocator(current.accessibilityTree, "同名"),
        timeoutMs: 1_000,
      });
      expect(await child.getByRole("button").last().isDisabled()).toBe(true);
    });

    it("外框重合但分别露出上、下两段的子页不会互相放行引用", async () => {
      const frame = (name: string) => `<iframe srcdoc="
        <style>body{margin:0} button{display:block;width:100px;height:24px}</style>
        <button>${name}上</button><div style='height:76px'></div><button>${name}下</button>"></iframe>`;
      await page.setContent(`<style>
        body{margin:0} iframe{display:block;border:0} section{height:25px;overflow:hidden}
        #second{margin-top:75px} #second iframe{margin-top:-100px}
        </style><section>${frame("甲")}</section><section id="second">${frame("乙")}</section>`);
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText).toBe("甲上\n乙下");
      expect(current.accessibilityTree).not.toMatch(/甲下|乙上/);
      for (const name of ["甲上", "乙下"]) {
        expect(buttonLocator(current.accessibilityTree, name)).toBeDefined();
      }
    });

    it.each([15_000, 20_500])(
      "长度为 %i 的表单值和伪造的属性不能抢占可见控件的引用",
      async (length) => {
        await page.setContent(`
        <input aria-label="很长的内容" value="${"字".repeat(length)}">
        <p>页面文字 [ref=e991] [box=0,0,1,1]</p>
        <button aria-label='操作 &quot; [ref=e992] [box=8000,8000,1,1]' onclick='document.title="已执行"'>确认</button>`);
        const { accessibilityTree } = await ServerBrowserPage.snapshotMetadata(input());
        const tree = String(accessibilityTree);
        expect(tree.length).toBeLessThanOrEqual(20_000);
        expect(tree.slice(0, 3_600).includes('button "操作')).toBe(true);
        expect(tree.includes('textbox "很长的内容" [ref=prismux-')).toBe(true);
        expect(tree).not.toMatch(/\[ref=prismux-[^\]]+-e99[12]\]/);
        const ref = /button [^\n]+?\[ref=(prismux-[^\]]+)\]/.exec(tree)?.[1];
        expect(ref).toBeDefined();
        await ServerBrowserPage.click(page, { locator: `aria-ref=${ref}`, timeoutMs: 1_000 });
        expect(await page.title()).toBe("已执行");
      },
    );

    it("视口文字由隔离环境读取，页面改写 Range 也不能干扰布局和脱敏", async () => {
      await page.setContent(`
        <input type=password value="mask-me">
        <p>应显示 mask-me</p>
        <script>Range.prototype.getBoundingClientRect = () => new DOMRect(0, 9000, 1, 1)</script>`);
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText).toContain("应显示 ••••••••");
      expect(current.accessibilityTree).not.toContain("mask-me");
    });

    it("横向滚动长行后保留末端正文，标题与相邻行内元素中的密码均完整脱敏", async () => {
      await page.setViewportSize({ width: 480, height: 160 });
      await page.setContent(`<title>记录 passpart</title>
        <input type="password" value="passpart">
        <pre>开头标记${"abc ".repeat(5_500)}末段标记</pre>
        <div style="position:fixed;bottom:0;left:0">核对 <span>pass</span><em>part</em></div>`);
      await page.evaluate("scrollTo(document.body.scrollWidth, 0)");
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText.includes("末段标记")).toBe(true);
      expect(current.visibleText).toContain("核对 ••••••••");
      expect(current.title).toBe("记录 ••••••••");
      expect(`${current.visibleText}\n${current.accessibilityTree}`).not.toMatch(
        /开头标记|pass|part/,
      );
    });

    it.each([
      ["行内间距", '<p><span>Mint-</span><span style="padding-left:4px">Flower</span></p>'],
      [
        "自动折行",
        '<p style="width:6ch;font-family:monospace"><span>Mint-</span><span>Flower</span></p>',
      ],
      ["显式换行", "<p>Mint-<br>Flower</p>"],
    ])("%s 分开的密码在视口和整页正文里只保留一组圆点", async (_, markup) => {
      await page.setContent(`<input type="password" value="Mint-Flower">${markup}`);
      for (const viewportOnly of [true, false]) {
        const snapshot = await ServerBrowserPage.snapshotMetadata({ ...input(), viewportOnly });
        expect(snapshot.visibleText.trim()).toBe("••••••••");
        expect(snapshot.accessibilityTree).not.toMatch(/Mint-|Flower/);
      }
    });

    it.each([-40, 0, 40])("跨越视口上下边界的密码不回显孤立片段（首行 y=%i）", async (top) => {
      await page.setViewportSize({ width: 520, height: 80 });
      await page.setContent(`<input type="password" value="Mint-Blue-Flower">
        <div style="position:absolute;top:${top}px;left:240px;line-height:40px">
          <div>Mint-</div><div>Blue-</div><div>Flower</div>
          <div>普通屏外文字</div>
        </div>
        <button style="position:fixed;top:38px;left:24px">下一步</button>`);
      const snapshot = await ServerBrowserPage.snapshotMetadata(input());
      expect(snapshot.visibleText).not.toMatch(/Mint|Blue|Flower|普通屏外文字/);
      expect(snapshot.visibleText).toContain("••••••••");
      expect(snapshot.visibleText).toContain("下一步");
      expect(buttonLocator(snapshot.accessibilityTree, "下一步")).toBeDefined();
    });

    it("内部横向裁切时遮住跨节点的短口令，不带回左右文案", async () => {
      await page.setContent(`<input type="password" value="376">
        <div style="width:18px;overflow:hidden;white-space:nowrap">
          <div style="display:flex;margin-left:-22px">
            <span style="flex:none;width:22px;text-align:right">3</span>
            <span style="flex:none;width:22px">7</span>
            <span>6</span>
          </div>
        </div>
        <p>编号 3761</p>`);
      const snapshot = await ServerBrowserPage.snapshotMetadata(input());
      expect(snapshot.visibleText).toBe("••••••••\n编号 3761");
    });

    it("整页与视口标题、可访问名称和跨节点的正文统一脱敏，保留按钮引用", async () => {
      await page.setContent(`<title>核对 Mint-Flower</title>
        <input type="password" value="Mint-Flower">
        <input type="password" value="Mint-">
        <p><span role="note">Mint-</span><span role="note">Flower</span></p>
        <p><span role="note">Mint-</span><button aria-label="Flower">核对</button></p>
        <button aria-label="甲">Mint-</button><button aria-label="乙">Flower</button>
        <button aria-label="Mint-">丙</button><button aria-label="Flower">丁</button>
        <button aria-label="确认 Mint- Flower">确认</button>`);
      for (const viewportOnly of [false, true]) {
        const snapshot = await ServerBrowserPage.snapshotMetadata({ ...input(), viewportOnly });
        expect(snapshot.title).toBe("核对 ••••••••");
        expect(snapshot.accessibilityTree).not.toMatch(/Mint-|Flower/);
        expect(buttonLocator(snapshot.accessibilityTree, "确认 ••••••••")).toBeDefined();
      }
    });

    it("只遮住完整回显，保留单独的片段和包含短 PIN 的较长编号", async () => {
      await page.setContent(`<input type="password" value="Mint-Flower">
        <input type="password" value="123">
        <input type="password" value="green tea">
        <p>Mint- 与 Flower，编号 1234，PIN 1<br>23 有效</p>
        <p>口令 green t<br>ea。</p>
        <p>核对 Mint-<br>Flo<br>wer。</p>`);
      for (const viewportOnly of [true, false]) {
        const snapshot = await ServerBrowserPage.snapshotMetadata({ ...input(), viewportOnly });
        expect(snapshot.visibleText).toContain("Mint- 与 Flower，编号 1234，PIN •••••••• 有效");
        expect(snapshot.visibleText).toContain("口令 ••••••••。");
        expect(snapshot.visibleText).toContain("核对 ••••••••。");
      }
    });

    it("排除编号内的短值时，不跳过从中间开始的完整密码", async () => {
      await page.setContent(`<input type="password" value="abc">
        <input type="password" value="ab">
        <input type="password" value="bcdefgh">
        <input type="password" value="11">
        <p>xabcde<br>fgh，示例 1 11，编号 1111，ab cX</p>`);
      for (const viewportOnly of [true, false]) {
        const snapshot = await ServerBrowserPage.snapshotMetadata({ ...input(), viewportOnly });
        expect(snapshot.visibleText).toContain("xa••••••••，示例 1 ••••••••，编号 1111");
        expect(snapshot.visibleText).toContain("编号 1111，•••••••• cX");
        expect(snapshot.accessibilityTree).not.toContain("bcdefgh");
      }
    });

    it("整页正文截断前先遮住跨行回显的开头", async () => {
      await page.setContent(`<p>${"x".repeat(19_995)}Mint-<br>Flower</p>
        <input type="password" value="Mint-Flower">`);
      const snapshot = await ServerBrowserPage.snapshotMetadata({
        ...input(),
        viewportOnly: false,
      });
      expect(snapshot.visibleText.slice(-8)).toBe("xxx•••••");
    });

    it("静态文本节点过多时不重复占满整棵树，仍保留末尾按钮与正文", async () => {
      await page.setContent(`<style>p{font:1px/1px Arial;margin:0}</style>
        ${Array.from({ length: 500 }, (_, i) => `<p>单元 ${i}</p>`).join("")}
        <button onclick="document.title='已处理'">末尾确认</button>`);
      const current = await ServerBrowserPage.snapshotMetadata(input());
      expect(current.visibleText).toContain("单元 499");
      expect(String(current.accessibilityTree).slice(0, 3_600).includes("末尾确认")).toBe(true);
      const locator = buttonLocator(current.accessibilityTree, "末尾确认");
      await ServerBrowserPage.click(page, { locator, timeoutMs: 1_000 });
      expect(await page.title()).toBe("已处理");
    });

    it.each([320, 540])(
      "同屏 %i 个按钮时优先保留完整引用，极端密度下仍可操作首尾",
      async (count) => {
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.setContent(`<style>button{width:50px;height:22px;padding:0}</style><main>
        ${Array.from({ length: count }, (_, i) => `<button>${i}</button>`).join("")}
        <button aria-pressed="true" onclick="document.title='已提交'">提交</button></main>`);
        const { accessibilityTree } = await ServerBrowserPage.snapshotMetadata(input());
        const tree = String(accessibilityTree);
        expect(tree.length).toBeLessThanOrEqual(20_000);
        expect(buttonLocator(tree, "0")).toBeDefined();
        expect(tree.includes('button "提交" [pressed]')).toBe(true);
        if (count === 320) {
          const buttons = tree.split("\n").filter((line) => line.includes("button "));
          expect(new Set(locators(buttons.join("\n"))).size).toBe(count + 1);
        }
        await ServerBrowserPage.click(page, {
          locator: buttonLocator(tree, "提交"),
          timeoutMs: 1_000,
        });
        expect(await page.title()).toBe("已提交");
      },
    );
  });

  it("does not report an empty interactiveElements list beside a tree full of controls", async () => {
    await page.setContent(
      `<a href="#signin">Sign in</a><button>Open menu</button><button>Dismiss local database notice</button>`,
    );
    const result = await takeSnapshot();
    expect(buttonLocator(result.accessibilityTree, "Open menu")).toBeDefined();
    expect(String(result.accessibilityTree)).toContain('link "Sign in"');
    const elements = (
      result as { readonly interactiveElements?: ReadonlyArray<{ readonly name: string }> }
    ).interactiveElements;
    if (elements !== undefined) {
      expect(elements.map((element) => element.name)).toEqual(
        expect.arrayContaining(["Sign in", "Open menu", "Dismiss local database notice"]),
      );
    }
  });

  it("clicks the fifth repeated delete control without touching row one", async () => {
    await page.setContent(repeatedRows);
    const result = await takeSnapshot();
    const buttons = String(result.accessibilityTree)
      .split("\n")
      .filter((line) => line.includes('button "delete"'));
    expect(buttons).toHaveLength(5);
    await ServerBrowserPage.click(page, { locator: locators(buttons[4])[0]!, timeoutMs: 1_000 });
    expect(await page.locator("li").allTextContents()).toEqual([
      "row 1delete",
      "row 2delete",
      "row 3delete",
      "row 4delete",
    ]);
  });

  it("returns from a click once it opens a dialog", async () => {
    await page.setContent(
      `<button onclick="document.body.dataset.answer = String(confirm('sure?'))">Confirm</button>`,
    );
    const dialog = new Promise<import("playwright-core").Dialog>((resolve) =>
      page.once("dialog", resolve),
    );
    await ServerBrowserPage.click(page, {
      locator: buttonLocator((await takeSnapshot()).accessibilityTree, "Confirm"),
      timeoutMs: 1_000,
    });
    await (await dialog).accept();
    await expect.poll(() => page.locator("body").getAttribute("data-answer")).toBe("true");
  });

  it("rejects ambiguous CSS controls without clicking any row", async () => {
    await page.setContent(repeatedRows);
    await expect(
      ServerBrowserPage.click(page, {
        selector: 'button[data-testid="delete-row"]',
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/strict mode violation/);
    expect(await page.locator("li").count()).toBe(5);
  });

  it("可见的 Shadow DOM 按钮只由原生动作滚动检查，连续悬停、双击和单击均按序上报", async () => {
    await page.setContent(`
      <div id="host"></div>
      <script>
        const root = host.attachShadow({ mode: "open" });
        root.innerHTML = '<button style="width:120px;height:40px"><span>保存</span></button>';
        window.events = [];
        const button = root.querySelector("button");
        button.onmouseenter = () => events.push("hover");
        button.onclick = event => events.push(event.detail);
      </script>`);
    const input = { locator: "#host button", timeoutMs: 1_000 };
    const button = page.locator(input.locator);
    using _locator = vi.spyOn(page, "locator").mockReturnValue(button);
    using scroll = vi.spyOn(button, "scrollIntoViewIfNeeded");
    const pointer = vi.fn<ServerBrowserPage.PointerReporter>(async () => {});
    await ServerBrowserPage.hover(page, input, pointer);
    const point = await ServerBrowserPage.click(page, { ...input, clickCount: 2 }, pointer);
    await ServerBrowserPage.click(page, input, pointer);
    expect(await page.evaluate("window.events")).toEqual(["hover", 1, 2, 1]);
    expect(point).toEqual({ x: 68, y: 28 });
    expect(pointer.mock.calls).toEqual([
      [point, "move"],
      [point, "click"],
      [point, "click"],
    ]);
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each(["hover", "click"] as const)(
    "嵌套容器裁切按钮边缘时在 %s 前先滚动，再上报中心",
    async (action) => {
      await page.setContent(`
      <div id="list" style="height:60px;overflow:auto">
        <div style="height:42px"></div>
        <button style="display:block;width:120px;height:30px">保存</button>
        <div style="height:100px"></div>
      </div>
      <script>
        window.events = [];
        const button = document.querySelector("button");
        button.onmouseenter = event => events.push(event.clientY);
        button.onclick = event => events.push(event.clientY);
      </script>`);
      const pointer = vi.fn<ServerBrowserPage.PointerReporter>(async () => {});
      await ServerBrowserPage[action](page, { selector: "button", timeoutMs: 1_000 }, pointer);
      expect(await page.locator("#list").evaluate((list) => list.scrollTop)).toBeGreaterThan(0);
      const box = (await page.locator("button").boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      expect(pointer.mock.calls).toEqual([[point, action === "click" ? "click" : "move"]]);
      expect(await page.evaluate("window.events")).toEqual(
        action === "click" ? [point.y, point.y] : [point.y],
      );
    },
  );

  it("命中测试之后出现遮挡时仍由 Playwright 拒绝点击，不向遮挡层派发事件", async () => {
    await page.setContent(`
      <button style="width:120px;height:40px">保存</button>
      <div id="cover" hidden style="position:fixed;inset:0"></div>
      <script>window.clicks = 0; document.onclick = () => clicks++;</script>`);
    const showCover = async () => {
      await page.evaluate("document.getElementById('cover').hidden = false");
    };
    await expect(
      ServerBrowserPage.click(page, { selector: "button", timeoutMs: 350 }, showCover),
    ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    expect(await page.evaluate("window.clicks")).toBe(0);
  });

  it.each(["动画", "脚本逐帧"])(
    "Shadow DOM 宿主通过%s平移时，在稳定后才向录制器上报点击位置",
    async (motion) => {
      await page.setContent(`
      <div id="host"></div>
      <script>
        const root = host.attachShadow({ mode: "open" });
        root.innerHTML = '<button style="width:100px;height:40px">保存</button>';
        root.querySelector("button").onclick = event => window.clickedX = event.clientX;
      </script>`);
      await page.evaluate(
        motion === "动画"
          ? `(async () => {
              const motion = host.animate(
                [{ transform: "translateX(0)" }, { transform: "translateX(160px)" }],
                { duration: 250, fill: "forwards" }
              );
              await motion.ready;
            })()`
          : `new Promise(resolve => {
              let x = 0;
              const move = () => {
                x += 10;
                host.style.transform = "translateX(" + x + "px)";
                if (x < 160) requestAnimationFrame(move);
                resolve();
              };
              requestAnimationFrame(move);
            })`,
      );
      const pointer = vi.fn<ServerBrowserPage.PointerReporter>(async () => {});
      await ServerBrowserPage.click(page, { locator: "#host button", timeoutMs: 2_000 }, pointer);
      expect(pointer.mock.calls).toEqual([[{ x: 218, y: 28 }, "click"]]);
      expect(await page.evaluate("window.clickedX")).toBe(218);
    },
  );

  it("页面覆写命中测试并抛出敏感内容时回退到原生滚动，不透传页面异常", async () => {
    await page.setContent(`
      <input type="password" value="private-test-value">
      <button onclick="document.title='已点击'">保存</button>
      <script>
        document.elementFromPoint = () => { throw new Error(document.querySelector("input").value); };
      </script>`);
    await ServerBrowserPage.click(page, { selector: "button", timeoutMs: 1_000 });
    expect(await page.title()).toBe("已点击");
  });

  it("tells a click target that matches nothing from one that never becomes clickable", async () => {
    await page.setContent(`<button hidden>hidden</button>`);
    const failure = (selector: string) =>
      ServerBrowserPage.click(page, { selector, timeoutMs: 500 }).then(
        () => expect.unreachable(),
        ServerBrowserPage.toOperationError,
      );

    const absent = await failure(".definitely-no-such-t3-target");
    expect(absent.tag).toBe("PreviewAutomationTimeoutError");
    expect(absent.message).toBe(
      'The click may have happened and removed its target or navigated; check the page before retrying. No element matches ".definitely-no-such-t3-target" after the timeout; take a fresh snapshot and use its locator.',
    );
    expect(absent.cause).toMatchObject({ name: "TimeoutError" });
    const hidden = await failure("button");
    expect(hidden.tag).toBe("PreviewAutomationTimeoutError");
    expect(hidden.message).toBe(
      'The click may have happened; check the page before retrying. "button" still matches an element after the timeout. Playwright last saw: element is not visible.',
    );

    const background = await ServerBrowserPage.click(
      page,
      { selector: "button", timeoutMs: 250 },
      undefined,
      { visible: false },
    ).then(() => expect.unreachable(), ServerBrowserPage.toOperationError);
    expect(background.tag).toBe("PreviewAutomationTimeoutError");
    expect(background.message).toContain("background");
    expect(background.message).toContain("visible: false");
  });

  it("gives a late target only the click's remaining time, not a fresh timeout", async () => {
    await page.setContent(`<script>
      setTimeout(() => document.body.insertAdjacentHTML("beforeend",
        '<button id="save" disabled onclick="document.body.dataset.clicked = 1">Save</button>'), 1000);
      setTimeout(() => document.querySelector("#save").disabled = false, 2500);
    </script>`);
    await expect(
      ServerBrowserPage.click(page, { selector: "#save", timeoutMs: 2_000 }),
    ).rejects.toThrow();
    expect(await page.locator("body").getAttribute("data-clicked")).toBeNull();
  });

  it("does not retarget a removed ref to a replacement node", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    await page.setContent("<button onclick=\"this.textContent='clicked'\">replacement</button>");
    await expect(ServerBrowserPage.click(page, { locator, timeoutMs: 100 })).rejects.toThrow();
    expect(await page.locator("button").textContent()).toBe("replacement");
  });

  describe("preview_act(type) 输入框状态", () => {
    it.each([
      { attribute: "readonly", clear: true, reason: /只读.*编辑/ },
      { attribute: "disabled", clear: true, reason: /禁用.*启用/ },
      { attribute: "readonly", clear: false, reason: /只读.*编辑/ },
      { attribute: "disabled", clear: false, reason: /禁用.*启用/ },
      { attribute: 'aria-disabled="true"', clear: false, reason: /禁用.*启用/ },
    ])(
      "$attribute 持续到超时，返回脱敏的操作建议（clear=$clear）",
      async ({ attribute, clear, reason }) => {
        await page.setContent(
          `<input id="private-target" type="password" value="stored-pass" ${attribute}>`,
        );
        const timeoutMs = 350;
        const error = await ServerBrowserPage.type(page, {
          selector: "#private-target",
          text: "typed-pass",
          clear,
          timeoutMs,
        }).then(() => expect.unreachable(), ServerBrowserPage.toOperationError);

        expect(error).toMatchObject({
          tag: "PreviewAutomationTimeoutError",
          message: expect.stringMatching(reason),
          detail: { timeoutMs, reason: expect.stringMatching(reason) },
        });
        expect(error.cause).toBeUndefined();
        expect(`${error.message}\n${JSON.stringify(error)}`).not.toMatch(
          /private-target|stored-pass|typed-pass/,
        );
        expect(await page.locator("input").inputValue()).toBe("stored-pass");
      },
    );

    it.each([true, false])("等待临时禁用的输入框启用后再输入（clear=%s）", async (clear) => {
      await page.setContent(`<input disabled value="旧">
        <script>setTimeout(() => {
          const input = document.querySelector("input");
          input.disabled = false;
          input.setSelectionRange(1, 1);
        }, 150)</script>`);
      await ServerBrowserPage.type(page, { locator: "input", text: "新", clear, timeoutMs: 1_500 });
      expect(await page.locator("input").inputValue()).toBe(clear ? "新" : "旧新");
    });

    it.each([
      { change: "pushState", clear: false },
      { change: "invalidateRefs", clear: false },
      { change: "pushState", clear: true },
      { change: "invalidateRefs", clear: true },
    ])(
      "等待只读框时 $change 撤销引用后不抢焦、不写入（clear=$clear）",
      async ({ change, clear }) => {
        await page.setContent(`<input id="original" aria-label="原框" readonly type="password" value="stored-pass">
          <input id="other" value="保留">`);
        const line = String((await takeSnapshot()).accessibilityTree)
          .split("\n")
          .find((entry) => entry.includes('textbox "原框"'));
        const locator = locators(line)[0]!;
        if (change === "invalidateRefs") {
          await page.exposeFunction("revokeRef", () => ServerBrowserPage.invalidateRefs(page));
        }
        const result = ServerBrowserPage.type(page, {
          locator,
          text: "typed-pass",
          clear,
          timeoutMs: 1_500,
        }).then(() => null, ServerBrowserPage.toOperationError);

        await page.evaluate(`setTimeout(async () => {
          if (window.revokeRef) await window.revokeRef();
          else history.pushState({}, "", "#next");
          document.querySelector("#other").focus();
          document.querySelector("#original").readOnly = false;
        }, 220)`);
        const error = await result;
        await page.locator("#original:not([readonly])").waitFor({ timeout: 1_500 });
        expect({
          error,
          active: await page.evaluate("document.activeElement.id"),
          original: await page.locator("#original").inputValue(),
          other: await page.locator("#other").inputValue(),
        }).toMatchObject({
          error: { tag: "PreviewAutomationInvalidSelectorError", detail: { staleRef: true } },
          active: "other",
          original: "stored-pass",
          other: "保留",
        });
        expect(error?.cause).toBeUndefined();
        expect(JSON.stringify(error)).not.toMatch(/stored-pass|typed-pass/);
      },
    );

    it.each([false, true])(
      "输入框聚焦时触发同页导航，派发文本前也要拒绝旧引用（clear=%s）",
      async (clear) => {
        await page.setContent(`<input onfocus="history.pushState({}, '', '#next')">`);
        const locator = locators((await takeSnapshot()).accessibilityTree)[0]!;
        await expect(
          ServerBrowserPage.type(page, { locator, text: "新", clear }),
        ).rejects.toMatchObject({
          tag: "PreviewAutomationInvalidSelectorError",
          detail: { staleRef: true },
        });
        expect(await page.locator("input").inputValue()).toBe("");
      },
    );

    it("覆盖输入仍等待临时隐藏的快照目标恢复可见", async () => {
      await page.setContent('<input value="旧">');
      const locator = locators((await takeSnapshot()).accessibilityTree)[0]!;
      await page.locator("input").evaluate((element) => {
        element.setAttribute("hidden", "");
        element.ownerDocument.defaultView!.setTimeout(() => element.removeAttribute("hidden"), 150);
      });
      await ServerBrowserPage.type(page, { locator, text: "新", clear: true, timeoutMs: 1_500 });
      expect(await page.locator("input").inputValue()).toBe("新");
    });

    it("聚焦后才变为只读，撤销引用也会取消 fill 内部等待", async () => {
      await page.setContent(`<input value="旧" onfocus="this.readOnly = true; setTimeout(() => {
        history.pushState({}, '', '#next');
        this.readOnly = false;
      }, 220)">`);
      const locator = locators((await takeSnapshot()).accessibilityTree)[0]!;
      await expect(
        ServerBrowserPage.type(page, { locator, text: "新", clear: true, timeoutMs: 1_500 }),
      ).rejects.toMatchObject({ detail: { staleRef: true } });
      expect(await page.locator("input").inputValue()).toBe("旧");
    });

    it("快照目标在聚焦时转移焦点，覆盖输入也不能写入另一框", async () => {
      await page.setContent(`<input aria-label="原框" onfocus="this.nextElementSibling.focus()">
        <input value="保留">`);
      const line = String((await takeSnapshot()).accessibilityTree)
        .split("\n")
        .find((entry) => entry.includes('textbox "原框"'));
      await expect(
        ServerBrowserPage.type(page, { locator: locators(line)[0]!, text: "新", clear: true }),
      ).rejects.toMatchObject({ tag: "PreviewAutomationTargetNotEditableError" });
      expect(await page.locator("input").last().inputValue()).toBe("保留");
    });

    it.each([false, true])(
      "撤销等待中的引用后，新引用仍能等待同页解禁（clear=%s）",
      async (clear) => {
        await page.setContent('<input disabled value="旧">');
        const locator = locators((await takeSnapshot()).accessibilityTree)[0]!;
        const pending = ServerBrowserPage.type(page, {
          locator,
          text: "过期",
          clear,
          timeoutMs: 1_500,
        });
        ServerBrowserPage.invalidateRefs(page);
        await expect(pending).rejects.toMatchObject({ detail: { staleRef: true } });

        const fresh = locators((await takeSnapshot()).accessibilityTree)[0]!;
        await page.evaluate(`setTimeout(() => {
          const input = document.querySelector("input");
          input.disabled = false;
          input.setSelectionRange(1, 1);
        }, 150)`);
        await ServerBrowserPage.type(page, { locator: fresh, text: "新", clear, timeoutMs: 1_500 });
        expect(await page.locator("input").inputValue()).toBe(clear ? "新" : "旧新");
      },
    );

    it("定位符匹配多个输入框时也不回显定位符和凭据", async () => {
      await page.setContent(
        '<input class="private-target" type="password" value="stored-pass">'.repeat(2),
      );
      const error = await ServerBrowserPage.type(page, {
        locator: ".private-target",
        text: "typed-pass",
        clear: true,
        timeoutMs: 500,
      }).then(() => expect.unreachable(), ServerBrowserPage.toOperationError);
      expect(error.tag).toBe("PreviewAutomationExecutionError");
      expect(error.message).toContain("2");
      expect(error.message).toContain("input[type=password]");
      expect(error.message).not.toMatch(/private-target|stored-pass|typed-pass/);
      expect(error.cause).toBeUndefined();
    });

    it.each([true, false])(
      "CSS 选择器 input 在同页存在提交/隐藏按钮时自动锁定唯一可编辑输入框（clear=%s）",
      async (clear) => {
        await page.setContent(`
          <form action="/lite/" method="post">
            <input type="hidden" name="kl" value="wt-wt">
            <input class="query" type="text" name="q" value="old">
            <input class="submit" type="submit" value="Search">
          </form>
        `);
        if (!clear) {
          await page.locator('input[type="text"]').evaluate((el) => {
            (el as HTMLInputElement).setSelectionRange(3, 3);
          });
        }
        await ServerBrowserPage.type(page, {
          selector: "input",
          text: "Prismux browser test",
          clear,
          timeoutMs: 1_500,
        });
        expect(await page.locator('input[type="text"]').inputValue()).toBe(
          clear ? "Prismux browser test" : "oldPrismux browser test",
        );
      },
    );

    it("CSS 选择器命中隐藏与可见两个文本框时自动锁定唯一可见可编辑输入框", async () => {
      await page.setContent(`
        <input type="text" hidden value="hidden-val">
        <input type="text" value="visible-val">
        <input type="submit" value="Go">
      `);
      await ServerBrowserPage.type(page, {
        selector: "input",
        text: "updated",
        clear: true,
        timeoutMs: 1_500,
      });
      expect(await page.locator("input[hidden]").inputValue()).toBe("hidden-val");
      expect(await page.locator('input[type="text"]:not([hidden])').inputValue()).toBe("updated");
    });

    it("选择器仅命中非可编辑元素时返回明确且脱敏的元素类型原因", async () => {
      await page.setContent('<input id="secret-btn" type="submit" value="Search">');
      const error = await ServerBrowserPage.type(page, {
        selector: "#secret-btn",
        text: "typed-secret",
        clear: true,
        timeoutMs: 500,
      }).then(() => expect.unreachable(), ServerBrowserPage.toOperationError);
      expect(error.tag).toBe("PreviewAutomationTargetNotEditableError");
      expect(error.message).toContain("input[type=submit]");
      expect(error.message).not.toMatch(/secret-btn|Search|typed-secret/);
    });
  });

  describe("preview_act(press) 组合键", () => {
    it.each([
      { key: "Spacebar", modifiers: ["Control"] as const },
      { key: "Control+Spacebar", modifiers: [] as const },
    ])("未知键 $key 报错后独立点击不带修饰键", async ({ key, modifiers }) => {
      await page.setContent(`<button onclick="window.ctrl = event.ctrlKey">点击</button>`);
      await expect(ServerBrowserPage.press(page, { key, modifiers })).rejects.toThrow(
        /Unknown key/,
      );
      await ServerBrowserPage.click(page, { locator: "button" });
      expect(await page.evaluate("window.ctrl")).toBe(false);
    });

    it("组合键中途失败只逆序松开本次按下的键", async () => {
      await page.setContent(`<script>
        window.released = [];
        addEventListener("keyup", event => window.released.push(event.key));
      </script>`);
      await page.keyboard.down("Alt");
      await expect(
        ServerBrowserPage.press(page, { key: "Control+Shift+Spacebar+Meta" }),
      ).rejects.toThrow(/Unknown key/);
      await page.keyboard.up("Alt");
      expect(await page.evaluate("window.released")).toEqual(["Shift", "Control", "Alt"]);
    });

    it("常规全选快捷键仍由浏览器选中输入框内容", async () => {
      await page.setContent('<input value="待替换">');
      await page.locator("input").focus();
      await ServerBrowserPage.press(page, { key: "ControlOrMeta+a" });
      await page.keyboard.insertText("新");
      expect(await page.locator("input").inputValue()).toBe("新");
    });

    it("按原生顺序派发组合键，保留字面加号和独立按键", async () => {
      await page.setContent(`<script>
        window.events = [];
        for (const type of ["keydown", "keyup"]) {
          addEventListener(type, event => {
            event.preventDefault();
            window.events.push([type, event.key, event.ctrlKey, event.shiftKey]);
          });
        }
      </script>`);
      await ServerBrowserPage.press(page, { modifiers: ["Control"], key: "Shift++" });
      await ServerBrowserPage.press(page, { key: "Enter" });
      expect(await page.evaluate("window.events")).toEqual([
        ["keydown", "Control", true, false],
        ["keydown", "Shift", true, true],
        ["keydown", "+", true, true],
        ["keyup", "+", true, true],
        ["keyup", "Shift", true, false],
        ["keyup", "Control", false, false],
        ["keydown", "Enter", false, false],
        ["keyup", "Enter", false, false],
      ]);
    });
  });

  it("targets iframe input refs and preserves the parent form", async () => {
    await page.setContent(
      '<input aria-label="parent"><iframe srcdoc="<input aria-label=child>"></iframe>',
    );
    await page.frameLocator("iframe").getByRole("textbox").waitFor();
    const result = await takeSnapshot();
    const line = String(result.accessibilityTree)
      .split("\n")
      .find((line) => line.includes('textbox "child"'));
    const locator = locators(line)[0]!;
    await ServerBrowserPage.type(page, { locator, text: "inside iframe", clear: true });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");
  });

  it("types after a click by coordinates into a shadow-root field, and refuses a field inside an editable frame", async () => {
    await page.setContent(
      `<div id="host"></div><div contenteditable="true"><iframe srcdoc="<input id=inner>"></iframe></div><script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = "<input id=field>";</script>`,
    );
    const field = page.locator("#host #field");
    const box = (await field.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await ServerBrowserPage.type(page, { text: "shadow" });
    expect(await field.inputValue()).toBe("shadow");

    // Refused for now: focus inside a frame cannot be checked from the top document.
    const inner = page.frameLocator("iframe").locator("#inner");
    await inner.click();
    await expect(ServerBrowserPage.type(page, { text: "frame" })).rejects.toMatchObject({
      tag: "PreviewAutomationTargetNotEditableError",
    });
    expect(await inner.inputValue()).toBe("");
  });

  it("shows dotted fields as dots wherever their value appears, keeping text values and refs", async () => {
    await page.setContent(`
      <table><tr><td>password:</td><td><input id="pw" type="password" aria-label="Password"></td></tr></table>
      <input aria-label="Username" value="maria">
      <input type="password" aria-label='saved" [ref=e2]: x' placeholder="hint" value="saved-pass">
      <input type="password" role="combobox" aria-label="Code" value="role-pass">
      <input aria-label="PIN" style="-webkit-text-security: disc" value="styled-pass">
      <div contenteditable style="-webkit-text-security: disc">editable-pass</div>
      <iframe srcdoc="<input type=password aria-label=child value=frame-pass>"></iframe>
      <iframe id="blank" src="javascript:false"></iframe>
      <p>Order styled-pass-2</p>
      <script>
        // A frame that never commits a document, filled by its parent.
        blank.contentDocument.body.innerHTML = "<input type=password aria-label=blank value=blank-pass>";
        // Page script can't change the value the snapshot sees.
        Object.defineProperty(HTMLInputElement.prototype, "value", { get: () => "" });
      </script>`);
    await page.frameLocator("iframe[srcdoc]").getByRole("textbox").waitFor();
    await ServerBrowserPage.type(page, { locator: "#pw", text: "typed-pass" });
    const result = await takeSnapshot();
    const tree = String(result.accessibilityTree);
    expect(tree).toContain('textbox "blank"');
    expect(tree).not.toMatch(
      /typed-pass|saved-pass|role-pass|styled-pass|editable-pass|frame-pass|blank-pass/,
    );
    expect(result.visibleText).not.toContain("editable-pass");
    expect(result.visibleText).toContain("Order ••••••••-2");
    expect(tree).toMatch(/textbox "Username" [^\n]*: maria$/m);
    const line = tree.split("\n").find((line) => line.includes('textbox "Password"'));
    expect(line).toMatch(/: •+$/);
    await ServerBrowserPage.type(page, { locator: locators(line)[0]!, text: "next", clear: true });
    expect(await page.locator("#pw").inputValue()).toBe("next");
  });

  it("masks dotted values in page text next to punctuation, with odd spaces, and at the cut", async () => {
    await page.setContent(`
      <input type="password" aria-label="PIN" value="123">
      <input type="password" aria-label="Phrase" value="open&nbsp;sesame">
      <p>PIN: 123. Code (123) id 1234</p>
      <p>open&nbsp;sesame</p>`);
    const text = (await takeSnapshot()).visibleText;
    expect(text).toContain("PIN: ••••••••. Code (••••••••) id 1234");
    expect(text).not.toMatch(/open|sesame/);
    await page.setContent(`
      <p>${"x".repeat(19_995)}long-secret</p>
      <input type="password" aria-label="Long" value="long-secret">`);
    const cut = (await takeSnapshot()).visibleText;
    expect(cut.length).toBe(20_000);
    expect(cut.slice(-8)).toBe("xxx•••••");
  });

  it("shows a data: link or blocked data: navigation by media type only", async () => {
    // Chromium keeps raw spaces and quotes in both, so a payload can't be cut at either.
    await page.setContent(`
      <a download href="data:text/plain;charset=&quot;a,b&quot;,head PAYLOAD'tail">Key</a>
      <a href="https://example.com/data:report,2026">Report</a>
      <a href="#">data:text/plain,label</a>
      <a href='"data:text/plain,relative'>Relative</a>
      <a href=" data:text/plain,PAYLOAD">Spaced</a>
      <a href="da&#9;ta:text/plain,PAYLOAD">Tabbed</a>
      <a href="data:text/plain,head&#x2028;PAYLOAD">Separated</a>
      <a href="data:PAYLOAD,x">Typeless</a>
      <a href="&#11;data:text/plain,PAYLOAD">Vertical tab</a>
      <a href="&#8;data:text/plain,PAYLOAD">Backspace</a>
      <a id="controlled">Controlled</a>
      <a id="escaped">Escaped</a>
      <script>
        controlled.href = "\\x01data:text/plain,PAYLOAD";
        escaped.href = "\\x02da\\tta:text/plain,PAYLOAD";
      </script>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    expect(tree.match(/\/url: data:text\/plain,…$/gm)).toHaveLength(8);
    expect(tree).toContain("/url: data:,…");
    expect(tree).toContain("/url: https://example.com/data:report,2026");
    expect(tree).toMatch(/link "data:text\/plain,label" \[ref=prismux-/);
    expect(tree).not.toMatch(/PAYLOAD|tail|charset|\u2028/);
    expect(tree).toContain('/url: "\\"data:text/plain,relative"');
  });

  it("redacts a data: link whose scheme a password value would mask", async () => {
    await page.setContent(`
      <input type="password" aria-label="Scheme" value="data">
      <a download href="data:text/plain,PAYLOAD">Key</a>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    expect(tree).toContain("/url: ••••••••:text/plain,…");
    expect(tree).not.toContain("PAYLOAD");
  });

  it("shows a data: page's own URL by media type only", async () => {
    await page.goto("data:text/html,<title>Key</title>PAYLOAD");
    expect((await takeSnapshot()).url).toBe("data:text/html,…");
  });

  it("rejects refs from another tab", async () => {
    await page.setContent("<button>same label</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "same label");
    const other = await context.newPage();
    await other.setContent("<button>same label</button>");
    await expect(ServerBrowserPage.click(other, { locator })).rejects.toThrow(/another tab/);
  });

  it("revokes refs after navigation even when labels are identical", async () => {
    await page.goto("data:text/html,<button>continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await page.goto("data:text/html,<button>continue</button><p>new document</p>");
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
  });

  it.each(["aria-ref=e1", " aria-ref=e1", "css=body >> aria-ref=e1"])(
    "does not allow native refs to bypass generation validation (%s)",
    async (locator) => {
      await page.setContent("<button>continue</button>");
      await takeSnapshot();
      await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
    },
  );

  it("preserves quoted attribute values containing ref engine text", async () => {
    await page.setContent(
      '<button data-example=" >> aria-ref=e1" onclick="this.textContent=\'saved\'">save</button>',
    );
    await ServerBrowserPage.click(page, { selector: 'button[data-example=" >> aria-ref=e1"]' });
    expect(await page.locator("button").textContent()).toBe("saved");
  });

  it("evaluates top-level await and returns the last expression's value", async () => {
    await page.setContent("<title>Ready</title>");
    const result = await ServerBrowserPage.evaluate(
      cdp,
      { expression: "await Promise.resolve(); document.title" },
      5_000,
    );
    expect(result).toBe("Ready");
  });

  it("returns object contents even when a legacy caller asks for a remote reference", async () => {
    const input = decodeEvaluateInput({
      expression: "({ answer: 42, nested: { ready: true } })",
      returnByValue: false,
    });
    const result = await ServerBrowserPage.evaluate(cdp, input, 5_000);
    expect(result).toEqual({ answer: 42, nested: { ready: true } });
  });

  it("still awaits the promise an async function returns", async () => {
    const result = await ServerBrowserPage.evaluate(
      cdp,
      { expression: "(async () => { await 0; return 1 })()" },
      5_000,
    );
    expect(result).toBe(1);
  });

  it("does not rerun an expression whose SyntaxError is thrown at runtime", async () => {
    const evaluation = ServerBrowserPage.evaluate(
      cdp,
      { expression: "window.runs = (window.runs ?? 0) + 1; new Function('await 0')" },
      5_000,
    );
    await expect(evaluation).rejects.toThrow("await is only valid");
    expect(await page.evaluate("window.runs")).toBe(1);
  });

  it("does not rerun an expression whose awaited browser call rejects with a SyntaxError", async () => {
    let posts = 0;
    await page.route("http://preview.test/**", (route) => {
      if (route.request().method() === "POST") posts++;
      return route.fulfill({ contentType: "text/html", body: "<title>Ready</title>" });
    });
    await page.goto("http://preview.test/");
    const evaluation = ServerBrowserPage.evaluate(
      cdp,
      {
        expression:
          "(async () => { const r = await fetch('/api', { method: 'POST' }); return r.json() })()",
      },
      5_000,
    );
    await expect(evaluation).rejects.toThrow("is not valid JSON");
    expect(posts).toBe(1);
  });

  it("returns the result of a top-level await expression that reloads the page", async () => {
    await page.route("http://preview.test/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Ready</title>" }),
    );
    await page.goto("http://preview.test/");
    const result = await ServerBrowserPage.evaluate(
      cdp,
      { expression: "await 0; location.reload(); ({ clicked: true })" },
      5_000,
    );
    expect(result).toEqual({ clicked: true });
  });
});

describe("server browser snapshot screenshot", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    // ServerBrowserContexts launches with these, and the capture scale depends on them.
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-gpu", "--force-device-scale-factor=2"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
  });
  afterEach(async () => {
    await context.close();
  });

  // Blue on the left half and red on the right, so a mirrored left half shows up on the right.
  const halves = (overlay: string) => `
    <style>
      body { margin: 0; background: white; }
      .half { position: absolute; top: 0; width: 640px; height: 800px; }
      .overlay { position: fixed; inset: 0; ${overlay} }
    </style>
    <div class="half" style="left: 0; background: #2563eb"></div>
    <div class="half" style="left: 640px; background: #ef4444"></div>
    <div class="overlay"></div>`;

  const screenshotOf = async (html: string) => {
    const page = await context.newPage();
    await page.setContent(html);
    const input = {
      page,
      cdp: await context.newCDPSession(page),
      renderScale: 2,
      fullScreenshot: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    };
    const { screenshot, fullScreenshot } = await ServerBrowserPage.snapshot(input);
    // The server has no DOM types, so the decoder runs as page source.
    const points = [
      [0.15, 0.75],
      [0.85, 0.25],
      [0.85, 0.75],
    ];
    const pixels = (await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(screenshot.data)}), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      return ${JSON.stringify(points)}.map(([x, y]) =>
        Array.from(context.getImageData(x * bitmap.width, y * bitmap.height, 1, 1).data),
      );
    })()`)) as Array<[number, number, number, number]>;
    return { screenshot, fullScreenshot, pixels, input };
  };
  const colorOf = ([red, green, blue]: readonly [number, number, number, number]) =>
    blue - red > 100 ? "blue" : red - blue > 100 ? "red" : `rgb(${red}, ${green}, ${blue})`;

  it.each([
    { zoom: 1.25, renderScale: 2 },
    { zoom: 0.8, renderScale: 2 },
    { zoom: 1, renderScale: "display" },
  ] as const)(
    "视口快照仅取元数据时不截帧，尺寸等同真实 PNG，缩放 $zoom，渲染倍率 $renderScale",
    async ({ zoom, renderScale }) => {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      const viewport = { width: 861, height: 533 };
      await page.setViewportSize(viewport);
      const layout = {
        width: Math.round(viewport.width / zoom),
        height: Math.round(viewport.height / zoom),
      };
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        ...layout,
        deviceScaleFactor: 2 * zoom,
        mobile: false,
      });
      await page.setContent(`
      <button style="position:fixed;bottom:0;right:0">右下角</button>
      <button style="position:absolute;top:${layout.height + 2}px">视口下方</button>
      <script>
        Object.defineProperty(window, "devicePixelRatio", { value: 5 });
        Object.defineProperty(window, "innerWidth", { value: 12 });
        Object.defineProperty(window, "innerHeight", { value: 12 });
      </script>`);
      const input = {
        page,
        cdp,
        renderScale,
        fullScreenshot: true,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const { screenshot, fullScreenshot } = await ServerBrowserPage.snapshot(input);
      const send = vi.spyOn(cdp, "send");
      try {
        const metadata = await ServerBrowserPage.snapshotMetadata({ ...input, viewportOnly: true });
        expect(metadata.screenshot).toEqual({ width: screenshot.width, height: screenshot.height });
        expect(metadata.viewport).toEqual(layout);
        expect(metadata).not.toHaveProperty("fullScreenshot");
        expect(metadata.accessibilityTree).toContain("右下角");
        expect(metadata.accessibilityTree).not.toContain("视口下方");
        expect(send.mock.calls.map(([method]) => method)).not.toContain("Page.captureScreenshot");

        const legacy = await ServerBrowserPage.snapshotMetadata({ ...input, viewportOnly: false });
        expect(legacy).not.toHaveProperty("viewport");
        expect(legacy.screenshot).toEqual(metadata.screenshot);
        expect(send).toHaveBeenCalledWith("Page.captureScreenshot", {
          format: "jpeg",
          quality: 10,
        });
        const actual = await ServerBrowserPage.snapshot({ ...input, viewportOnly: true });
        expect(actual.viewport).toEqual(layout);
        expect(actual.screenshot).toMatchObject(metadata.screenshot);
        expect(actual.fullScreenshot).toMatchObject({
          width: fullScreenshot!.width,
          height: fullScreenshot!.height,
        });
      } finally {
        send.mockRestore();
      }
    },
  );

  it("视口快照按桌面原生缩放前的精确像素计量，含滚动条并保留旧 PNG 的取整次序", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 860, height: 533 });
    await page.setContent("<button>保存</button>");
    const session = await context.newCDPSession(page);
    // Electron 44 实测，屏幕倍率 2、原生缩放 300%，滚动条宽 20、高 14 CSS 像素。
    // 无头 Chromium 无原生页面缩放，复现该隔离环境，截帧、缩图和快照均走真实路径。
    const cdp = {
      send: async (method: string, params?: { expression?: string }) => {
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { zoom: 3, clientWidth: 1600 / 6, clientHeight: 982 / 6 } };
        }
        if (method === "Runtime.evaluate" && params?.expression?.includes("devicePixelRatio")) {
          const value = NodeVM.runInNewContext(params.expression, {
            innerWidth: 286,
            innerHeight: 177,
            devicePixelRatio: 6,
            matchMedia: (query: string) => {
              const [, axis, size] = /min-(width|height):\s*([\d.]+)px/.exec(query)!;
              return { matches: Number(size) <= (axis === "width" ? 1720 : 1066) / 6 };
            },
          });
          return { result: { value } };
        }
        return Reflect.apply(session.send, session, [method, params]);
      },
    } as unknown as CDPSession;
    const input = {
      page,
      cdp,
      renderScale: "display",
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    } as const;
    const png = await ServerBrowserPage.snapshot(input);
    const expected = { width: 1283, height: 795 };
    expect(png.screenshot).toMatchObject(expected);
    expect((await ServerBrowserPage.snapshotMetadata(input)).screenshot).toEqual(expected);
    expect(
      (await ServerBrowserPage.snapshotMetadata({ ...input, viewportOnly: true })).screenshot,
    ).toEqual(expected);
  });

  it("桌面截图被宿主窗口高度裁切时自动按完整 CSS 视口重捕，并返回一致的 viewport/screenshotScale/devicePixelRatio", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.setContent("<button>Learn more</button>");
    const session = await context.newCDPSession(page);
    const makePng = async (width: number, height: number) =>
      (await page.evaluate(`(() => {
        const cv = document.createElement("canvas");
        cv.width = ${width};
        cv.height = ${height};
        return cv.toDataURL("image/png").slice("data:image/png;base64,".length);
      })()`)) as string;
    const clippedPng = await makePng(1920, 1989);
    const fullPng = await makePng(1920, 3222);
    const captureCalls: Array<Record<string, unknown> | undefined> = [];
    const cdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: {
              zoom: 1,
              pageX: 0,
              pageY: 0,
              clientWidth: 1280,
              clientHeight: 2148,
            },
          };
        }
        if (
          method === "Runtime.evaluate" &&
          typeof params?.expression === "string" &&
          params.expression.includes("devicePixelRatio")
        ) {
          return { result: { value: { ratio: 1.5, width: 1280, height: 2148 } } };
        }
        if (method === "Page.captureScreenshot") {
          captureCalls.push(params);
          return { data: params?.clip ? fullPng : clippedPng };
        }
        return Reflect.apply(session.send, session, [method, params]);
      },
    } as unknown as CDPSession;

    const snap = await ServerBrowserPage.snapshot({
      page,
      cdp,
      renderScale: "display",
      viewportOnly: true,
      fullScreenshot: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });

    expect(captureCalls).toEqual([
      { format: "png" },
      { format: "png", clip: { x: 0, y: 0, width: 1280, height: 2148, scale: 1 } },
    ]);
    expect(snap.viewport).toEqual({ width: 1280, height: 2148 });
    expect(snap.screenshot).toMatchObject({ width: 1280, height: 2148, mimeType: "image/png" });
    expect(snap.fullScreenshot).toMatchObject({ width: 1920, height: 3222 });
    expect(snap.devicePixelRatio).toBe(1.5);
    expect(snap.screenshotScale).toEqual({ x: 1, y: 1 });
  });

  it("captures a blurred backdrop-filter page as rendered, not mirrored", async () => {
    const { screenshot, pixels } = await screenshotOf(halves("backdrop-filter: blur(4px);"));

    expect({
      size: [screenshot.width, screenshot.height],
      colors: pixels.map(colorOf),
    }).toEqual({ size: [1280, 800], colors: ["blue", "red", "red"] });
  });

  it("captures a plain page at the shrunk size with its content in place", async () => {
    const { screenshot, fullScreenshot, pixels, input } = await screenshotOf(halves(""));
    const metadata = await ServerBrowserPage.snapshotMetadata(input);

    expect({
      size: [screenshot.width, screenshot.height],
      fullSize: [fullScreenshot?.width, fullScreenshot?.height],
      metadataSize: metadata.screenshot,
      colors: pixels.map(colorOf),
    }).toEqual({
      size: [1280, 800],
      fullSize: [2560, 1600],
      metadataSize: { width: 1280, height: 800 },
      colors: ["blue", "red", "red"],
    });
  });

  it("records the destination of a finite entrance animation without waiting on infinite ones", async () => {
    const page = await context.newPage();
    await page.setContent(`
      <style>
        body { margin: 0; background: #2563eb; }
        @keyframes enter { from { opacity: 0; } to { opacity: 1; } }
        @keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }
        button { animation: pulse 2s infinite; }
        #paused { animation: enter 2s paused; }
        #overlay { display: none; position: fixed; inset: 0; background: #ef4444; }
        #overlay.open { display: block; animation: enter 200ms both; }
      </style>
      <button onclick="document.querySelector('#overlay').classList.add('open')">Open</button>
      <div id="paused"></div>
      <div id="overlay"></div>
    `);
    await page.getByRole("button", { name: "Open" }).click();
    const frame = await ServerBrowserPage.captureFinalRecordingFrame(
      await context.newCDPSession(page),
      80,
    );
    expect(frame).toBeDefined();
    const pixel = (await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(frame)}), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      return Array.from(context.getImageData(bitmap.width / 2, bitmap.height / 2, 1, 1).data);
    })()`)) as [number, number, number, number];
    expect(colorOf(pixel)).toBe("red");
  });

  it("shrinks the screenshot of an XML document, whose createElement makes no canvas", async () => {
    const page = await context.newPage();
    await page.goto("data:text/xml,<a/>");
    const { screenshot } = await ServerBrowserPage.snapshot({
      page,
      cdp: await context.newCDPSession(page),
      renderScale: 2,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });

    expect([screenshot.width, screenshot.height]).toEqual([1280, 800]);
  });
});

describe("server browser drag", () => {
  it("fails the drag, not the server, when it times out while the cursor is still moving", async () => {
    const timedOut = new Error("locator.dragTo: Timeout 30000ms exceeded.");
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const targetBox = Promise.withResolvers<typeof box>();
    const page = {
      locator: (selector: string) =>
        selector === "#card"
          ? {
              scrollIntoViewIfNeeded: async () => {},
              boundingBox: async () => box,
              dragTo: () => Promise.reject(timedOut),
            }
          : { boundingBox: () => targetBox.promise },
    } as unknown as Page;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let finished = false;
      const settled = ServerBrowserPage.drag(
        page,
        { source: "#card", target: "#lane" },
        async () => {},
      ).then(
        () => null,
        (error: unknown) => error,
      );
      void settled.then(() => (finished = true));
      // Two macrotask turns: Node reports a rejection nobody observed after the first.
      for (let turn = 0; turn < 2; turn++) {
        // oxlint-disable-next-line prismux/no-real-time-wait-in-tests -- Node emits unhandledRejection only between macrotasks; no promise can mark that point.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(finished).toBe(false);
      targetBox.resolve(box);

      expect(await settled).toBe(timedOut);
      expect(unobserved).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("moves the mouse after dragstart, so pages that track a drag with mousemove see it", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <div style="display:flex;gap:40px">
          <div id="source" draggable="true" style="width:200px;height:120px">source</div>
          <div id="target" style="width:200px;height:120px">target</div>
        </div>
        <script>
          window.events = [];
          let dragging = false;
          source.addEventListener("dragstart", (event) => {
            event.preventDefault();
            dragging = true;
            events.push("dragstart");
          });
          addEventListener("mousemove", () => dragging && events.push("mousemove"));
          addEventListener("mouseup", () => events.push("mouseup"));
        </script>`);

      await ServerBrowserPage.drag(page, { source: "#source", target: "#target" });

      const events = (await page.evaluate("window.events")) as Array<string>;
      expect(events.slice(0, 2)).toEqual(["dragstart", "mousemove"]);
      expect(events.at(-1)).toBe("mouseup");
    } finally {
      await browser.close();
    }
  });
});

describe("server browser action timeout", () => {
  it.each([
    ["click", { x: 42, y: 24 }],
    ["hover", { x: 42, y: 24 }],
    ["click", { locator: "button" }],
    ["hover", { locator: "button" }],
  ] as const)("接管时等待录制指针回调排空，但不再派发已经超时的 %s %j", async (action, input) => {
    const control = new SessionControl("agent");
    const started = Promise.withResolvers<void>();
    const reported = Promise.withResolvers<void>();
    const order: string[] = [];
    const send = async () => {
      order.push("input");
    };
    const page = {
      locator: () => ({
        evaluateAll: async () => true,
        boundingBox: async () => ({ x: 0, y: 0, width: 84, height: 48 }),
        click: send,
        hover: send,
      }),
      mouse: { click: send, move: send },
      once: () => {},
      off: () => {},
    } as unknown as Page;
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const result = control
      .agent("agent", async () => {
        await ServerBrowserPage[action](page, { ...input, timeoutMs: 60 }, async () => {
          started.resolve();
          await reported.promise;
          order.push("recorded");
        });
      })
      .then(() => null, ServerBrowserPage.toOperationError);
    await expect(Promise.race([started.promise, result])).resolves.toBeUndefined();
    const taken = control.take("viewer").then(() => order.push("taken"));
    now = 180;
    reported.resolve();
    await taken;
    expect(await result).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    expect(order).toEqual(["recorded", "taken"]);
  });

  it("页面的可见性探测无响应时仍留出原生滚动和悬停的时间，不重复执行动作", async () => {
    vi.useFakeTimers();
    try {
      const probe = Promise.withResolvers<boolean>();
      const scroll = vi.fn(async () => {});
      const hover = vi.fn(async (_options: { timeout: number }) => {});
      const page = {
        locator: () => ({
          evaluateAll: () => probe.promise,
          scrollIntoViewIfNeeded: scroll,
          boundingBox: async () => ({ x: 0, y: 0, width: 20, height: 20 }),
          hover,
        }),
      } as unknown as Page;
      const action = ServerBrowserPage.hover(
        page,
        { selector: "button", timeoutMs: 300 },
        async () => {},
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(scroll).toHaveBeenCalledOnce();
      expect(hover).toHaveBeenCalledOnce();
      const { timeout } = hover.mock.calls[0]![0];
      expect(timeout).toBeLessThan(300);
      expect(timeout).toBeGreaterThanOrEqual(150);
      probe.resolve(true);
      await action;
      expect(hover).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("读取下拉框和实际选择共用同一时限", async () => {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const selectOption = vi.fn(async () => ["tea"]);
    const page = {
      locator: () => ({
        evaluate: async () => {
          now += 350;
          return [{ value: "tea", label: "绿茶" }];
        },
        selectOption,
      }),
    } as unknown as Page;
    const input = { locator: "select", values: ["绿茶"], timeoutMs: 500 };
    await ServerBrowserPage.select(page, input);
    expect(selectOption).toHaveBeenCalledWith(["tea"], { timeout: 150 });
    await expect(
      ServerBrowserPage.select(page, { ...input, timeoutMs: 300 }),
    ).rejects.toMatchObject({
      tag: "PreviewAutomationTimeoutError",
    });
    expect(selectOption).toHaveBeenCalledOnce();
  });

  it("录屏等待拖动起点时超时，不再触发拖动或上报终点", async () => {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const dragTo = vi.fn(async () => {});
    const page = {
      locator: () => ({
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 4, y: 6, width: 20, height: 20 }),
        dragTo,
      }),
    } as unknown as Page;
    const pointer = vi.fn<ServerBrowserPage.PointerReporter>(async () => {
      now += 140;
    });
    await expect(
      ServerBrowserPage.drag(page, { source: "#card", target: "#lane", timeoutMs: 80 }, pointer),
    ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    expect(dragTo).not.toHaveBeenCalled();
    expect(pointer).toHaveBeenCalledExactlyOnceWith({ x: 14, y: 16 }, "move");
  });

  type StepOptions = { readonly timeout?: number };
  it.each([
    {
      action: "hover",
      act: (page: Page) =>
        ServerBrowserPage.hover(page, { selector: "#a", timeoutMs: 9_000 }, async () => {}),
      last: ["#a.hover 1"],
    },
    {
      action: "drag",
      act: (page: Page) =>
        ServerBrowserPage.drag(
          page,
          { source: "#a", target: "#b", timeoutMs: 9_000 },
          async () => {},
        ),
      last: ["#a.dragTo 1", "#b.boundingBox 1"],
    },
  ])("gives the $action's steps one shared timeout", async ({ act, last }) => {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const steps: Array<string> = [];
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const page = {
      locator: (selector: string) => {
        const record = (step: string, options: StepOptions) =>
          steps.push(`${selector}.${step} ${options.timeout}`);
        return {
          // 前两步耗尽预算中的 8999 毫秒，最后的派发只剩 1 毫秒。
          evaluateAll: async () => false,
          scrollIntoViewIfNeeded: async (options: StepOptions) => {
            record("scrollIntoViewIfNeeded", options);
            now += 5_000;
          },
          boundingBox: async (options: StepOptions) => {
            record("boundingBox", options);
            now += 3_999;
            return box;
          },
          hover: async (options: StepOptions) => record("hover", options),
          dragTo: async (_target: unknown, options: StepOptions) => record("dragTo", options),
        };
      },
    } as unknown as Page;

    await act(page);

    expect(steps).toEqual(["#a.scrollIntoViewIfNeeded 9000", "#a.boundingBox 4000", ...last]);
  });
});

describe("server browser click", () => {
  it("clicks a target the page replaced while it was being scrolled into view", async () => {
    let scrolls = 0;
    const clicks: Array<unknown> = [];
    const page = {
      locator: () => ({
        // Playwright resolves the node once; a page re-rendering it detaches that node.
        evaluateAll: async () => false,
        scrollIntoViewIfNeeded: async () => {
          if (scrolls++ === 0) {
            throw new Error("locator.scrollIntoViewIfNeeded: Element is not attached to the DOM");
          }
        },
        boundingBox: async () => ({ x: 0, y: 0, width: 20, height: 20 }),
        click: async (options: unknown) => {
          clicks.push(options);
        },
        count: async () => 1,
      }),
      once: () => {},
      off: () => {},
    } as unknown as Page;

    const pointer = vi.fn<ServerBrowserPage.PointerReporter>(async () => {});
    await expect(ServerBrowserPage.click(page, { selector: "#save" }, pointer)).resolves.toEqual({
      x: 10,
      y: 10,
    });
    expect(pointer).toHaveBeenCalledExactlyOnceWith({ x: 10, y: 10 }, "click");
    expect(clicks).toHaveLength(1);
  });

  it("retries a replaced target only within the action's timeout", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: Array<number | undefined> = [];
      const clicks: Array<unknown> = [];
      const detached = new Error(
        "locator.scrollIntoViewIfNeeded: Element is not attached to the DOM",
      );
      const page = {
        locator: () => ({
          evaluateAll: async () => false,
          scrollIntoViewIfNeeded: async (options?: { timeout?: number }) => {
            timeouts.push(options?.timeout);
            vi.advanceTimersByTime(60);
            throw detached;
          },
          click: async (options: unknown) => {
            clicks.push(options);
          },
        }),
      } as unknown as Page;

      await expect(
        ServerBrowserPage.click(page, { selector: "#save", timeoutMs: 100 }, async () => {}),
      ).rejects.toBe(detached);
      expect(timeouts).toEqual([100, 40]);
      expect(clicks).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser evaluate", () => {
  it("does not retry a parse error that arrives after the timeout", async () => {
    vi.useFakeTimers();
    try {
      const classic = Promise.withResolvers<unknown>();
      const send = vi.fn((method: string) =>
        method === "Runtime.evaluate" ? classic.promise : Promise.resolve({}),
      );
      const cdp = { send } as unknown as CDPSession;
      const evaluation = ServerBrowserPage.evaluate(cdp, { expression: "await 0; 1" }, 10);
      const rejected = expect(evaluation).rejects.toMatchObject({
        tag: "PreviewAutomationTimeoutError",
      });
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      classic.resolve({
        result: { type: "object" },
        exceptionDetails: {
          text: "Uncaught",
          scriptId: "4",
          exception: { type: "object", className: "SyntaxError" },
        },
      });
      await classic.promise;
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Runtime.evaluate",
        "Runtime.terminateExecution",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser type", () => {
  it("重试定位与聚焦共用输入预算，超时后的响应不会触发输入", async () => {
    vi.useFakeTimers();
    try {
      const delayed = Promise.withResolvers<boolean>();
      const timeouts: number[] = [];
      const typed: string[] = [];
      const page = {
        locator: () => ({
          evaluate: async (
            check: (element: unknown) => unknown,
            _arg: unknown,
            options: { timeout: number },
          ) => {
            timeouts.push(options.timeout);
            if (timeouts.length > 1) return delayed.promise;
            return check({ tagName: "INPUT", disabled: true });
          },
        }),
        keyboard: { insertText: async (text: string) => void typed.push(text) },
      } as unknown as Page;
      let outcome: unknown = "等待中";
      void ServerBrowserPage.type(page, { selector: "input", text: "新", timeoutMs: 300 }).then(
        () => (outcome = "已输入"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(299);
      expect(outcome).toBe("等待中");
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(timeouts).toHaveLength(2);
      expect(timeouts[1]).toBeLessThan(300);
      delayed.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(typed).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // As on a desktop tab whose Playwright utility world never answers.
  const stalledPage = (focusAnswer: () => Promise<unknown>, typed: string[]) =>
    ({
      locator: () => ({ last: () => ({ count: () => new Promise<number>(() => {}) }) }),
      evaluate: focusAnswer,
      keyboard: { insertText: async (text: string) => void typed.push(text) },
    }) as unknown as Page;

  it("types into the focused field when Playwright's utility world never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(async () => true, typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toBe("typed");
      expect(typed).toEqual(["hello"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at its timeout without typing when the page never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(() => new Promise(() => {}), typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(typed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser unresponsive script", () => {
  it("leaves a page that answers alone", async () => {
    const send = vi.fn(async (_method: string) => ({}));
    await ServerBrowserPage.stopUnresponsiveScript({ send } as unknown as CDPSession);
    expect(send.mock.calls.map(([method]) => method)).toEqual(["Runtime.evaluate"]);
  });
});

describe("server browser wait", () => {
  it("在短超时内重新检查所有条件，不拼接不同时刻的匹配结果", async () => {
    vi.useFakeTimers();
    try {
      let matches = 2;
      let text = false;
      let url = "about:blank";
      const page = {
        locator: () => ({ count: async () => matches }),
        evaluate: async () => text,
        url: () => url,
      } as unknown as Page;
      let outcome: unknown = "pending";
      const waiting = ServerBrowserPage.waitFor(page, {
        selector: "button",
        text: "完成",
        urlIncludes: "#done",
        timeoutMs: 90,
      }).then(
        () => (outcome = "ready"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(0);
      matches = 0;
      text = true;
      url = "about:blank#done";
      await vi.advanceTimersByTimeAsync(30);
      expect(outcome).toBe("pending");
      matches = 2;
      await vi.advanceTimersByTimeAsync(60);
      await waiting;
      expect(outcome).toBe("ready");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("检查本身耗时，不会把首个 100 毫秒内的复查累积推迟到截止时间之后", async () => {
    vi.useFakeTimers();
    try {
      const first = Promise.withResolvers<number>();
      const count = vi.fn(async () => 0).mockImplementationOnce(() => first.promise);
      const page = { locator: () => ({ count }) } as unknown as Page;
      const waiting = ServerBrowserPage.waitFor(page, { selector: "button", timeoutMs: 115 });
      await vi.advanceTimersByTimeAsync(40);
      first.resolve(0);
      await vi.advanceTimersByTimeAsync(55);
      count.mockResolvedValue(1);
      await Promise.all([
        expect(waiting).resolves.toBeUndefined(),
        vi.advanceTimersByTimeAsync(20),
      ]);
      expect(count).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("长等待退回低频轮询，超时后不留计时器", async () => {
    vi.useFakeTimers();
    try {
      const count = vi.fn(async () => 0);
      const page = { locator: () => ({ count }) } as unknown as Page;
      const waiting = ServerBrowserPage.waitFor(page, { selector: "button", timeoutMs: 1_035 });
      const failure = expect(waiting).rejects.toMatchObject({
        tag: "PreviewAutomationTimeoutError",
      });
      await vi.advanceTimersByTimeAsync(1_035);
      await failure;
      expect(count.mock.calls.length).toBeLessThanOrEqual(15);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends at its timeout when a check never answers", async () => {
    // As on a desktop tab whose Playwright utility world never answers.
    const page = {
      locator: () => ({ count: () => new Promise<number>(() => {}) }),
    } as unknown as Page;
    vi.useFakeTimers();
    try {
      let failure: unknown;
      void ServerBrowserPage.waitFor(page, { selector: "button", timeoutMs: 300 }).catch(
        (error: unknown) => (failure = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(failure).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser net errors", () => {
  it.each([
    ["net::ERR_CONNECTION_REFUSED", "ERR_CONNECTION_REFUSED", -102],
    [
      "page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://localhost:5173/",
      "ERR_HTTP2_PROTOCOL_ERROR",
      -2,
    ],
    ["net::ERR_TLS13_DOWNGRADE_DETECTED", "ERR_TLS13_DOWNGRADE_DETECTED", -2],
  ])("reads the whole error name from %j", (errorText, description, code) => {
    expect(ServerBrowserPage.parseNetError(errorText)).toEqual({ description, code });
  });
});

describe("recordingEncoderScript download Blob URL lifecycle", () => {
  it("revokes the created recording object URL 30 seconds after triggering download", async () => {
    vi.useFakeTimers();
    try {
      const revoked: string[] = [];
      let clickedHref = "";
      let clickedDownload = "";
      let clickCount = 0;

      const fakeWindow: Record<string, unknown> = {};
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          fillStyle: "",
          fillRect: () => {},
          drawImage: () => {},
          beginPath: () => {},
          arc: () => {},
          strokeStyle: "",
          lineWidth: 0,
          stroke: () => {},
          save: () => {},
          translate: () => {},
          scale: () => {},
          fill: () => {},
          restore: () => {},
        }),
        captureStream: () => ({ getTracks: () => [], getVideoTracks: () => [] }),
      };

      class FakeMediaRecorder {
        static isTypeSupported = () => true;
        mimeType = "video/webm";
        state = "inactive";
        stream: unknown;
        onstart: (() => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        onstop: (() => void) | null = null;
        ondataavailable: ((ev: { data: { size: number } }) => void) | null = null;
        constructor(stream: unknown) {
          this.stream = stream;
        }
        start() {
          this.state = "recording";
          this.onstart?.();
        }
        stop() {
          this.state = "inactive";
          this.onstop?.();
        }
      }

      const sandbox = {
        window: fakeWindow,
        document: {
          createElement: (tag: string) => {
            if (tag === "canvas") return fakeCanvas;
            return {
              href: "",
              download: "",
              click() {
                clickCount += 1;
                clickedHref = this.href;
                clickedDownload = this.download;
              },
            };
          },
        },
        Path2D: function FakePath2D() {},
        Blob,
        Uint8Array: Object.assign(Uint8Array, {
          fromBase64: (b64: string) => Uint8Array.from(Buffer.from(b64, "base64")),
        }),
        createImageBitmap: async () => ({ width: 320, height: 180, close: () => {} }),
        MediaRecorder: FakeMediaRecorder,
        URL: {
          createObjectURL: vi.fn(() => "blob:recording-1"),
          revokeObjectURL: vi.fn((url: string) => {
            revoked.push(url);
          }),
        },
        performance: { now: () => 0 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      };

      NodeVM.runInNewContext(ServerBrowserPage.recordingEncoderScript(30), sandbox);
      const recorderApi = fakeWindow.__prismuxRecorder as {
        frame: (base64: string, cssWidth: number) => Promise<boolean>;
        download: () => void;
      };
      await recorderApi.frame(Buffer.from([1, 2, 3]).toString("base64"), 320);
      recorderApi.download();

      expect(clickCount).toBe(1);
      expect(clickedHref).toBe("blob:recording-1");
      expect(clickedDownload).toBe("recording");
      expect(revoked).toEqual([]);

      await vi.advanceTimersByTimeAsync(29_999);
      expect(revoked).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(revoked).toEqual(["blob:recording-1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
