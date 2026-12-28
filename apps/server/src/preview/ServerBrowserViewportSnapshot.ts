// Playwright 会给包含「: 」的键加单引号。只从属性区读取坐标和引用，不能信任页面提供的名称和正文。
export const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:[\w-]{1,96}-)?(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/s;

type Parent = { depth: number; scope: string | undefined; visible: boolean; control: boolean };
export const CONTROL_ROLE =
  /^(?:button|checkbox|combobox|link|listbox|menuitem(?:checkbox|radio)?|option|radio|searchbox|slider|spinbutton|switch|tab|textbox|treeitem)$/;

// 输入值、长链接等可能占据整行，需给后续控件留出空间。可见正文仍按独立预算保留。
const MAX_INLINE_CHARS = 512;

const plainText = (value: string) => {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      // Playwright 也会输出 JSON 不支持的 YAML 转义，保留原文。
    }
  }
  return value;
};

type ViewportSnapshotOptions = {
  readonly rendered: string;
  readonly visibleBoxes: ReadonlySet<string>;
  readonly confirmed: ReadonlyMap<string, string> | undefined;
  readonly refPrefix: string;
  readonly limit: number;
};

/** 输入是已经完成整页脱敏的 Playwright 树。普通容器可以溢出，只有 iframe 会切换坐标系。 */
export function viewportSnapshot(tree: string, options: ViewportSnapshotOptions) {
  const { rendered, visibleBoxes, refPrefix, limit } = options;
  const root: Parent = {
    depth: -1,
    scope: "",
    visible: true,
    control: false,
  };
  const parents = [root];
  const rows: Array<{ key: string; body: string; ref: string | undefined; control: boolean }> = [];
  for (const line of tree.split("\n")) {
    const node = TREE_LINE.exec(line);
    if (!node) continue;
    const [, heading = "", name = "", attributes = "", value = ""] = node;
    const depth = heading.indexOf("-");
    while (parents.at(-1)!.depth >= depth) parents.pop();
    const parent = parents.at(-1)!;
    if (parent.scope === undefined) continue;
    const role = heading.slice(depth + 2).replace(/^'/, "");
    const box = /\[box=(-?\d+,-?\d+,\d+,\d+)\]/.exec(attributes)?.[1];
    const ref = /\[ref=((?:f\d+)?e\d+)\]/.exec(attributes)?.[1];
    const control = CONTROL_ROLE.test(role) || attributes.includes("[cursor=pointer]");
    // 每层 iframe 的矩形只在父页内有效。没有可靠测量的引用不能凭名称或相邻矩形放行。
    const key = box && parent.scope + box;
    const measured = key && (visibleBoxes.has(key) ? key : options.confirmed?.get(`${key}#${ref}`));
    // 纯文本和属性继承父节点。收起的原生下拉框选中项也没有独立矩形。
    const inherited =
      !ref &&
      parent.visible &&
      ((!box && (role === "text" || role.startsWith("/"))) ||
        (role === "option" && box === "0,0,0,0" && attributes.includes("[selected]")));
    const visible = measured !== undefined || inherited;
    if (value === ":") {
      const scope = role === "iframe" ? measured && measured + "/" : parent.scope;
      parents.push({ depth, scope, visible, control });
    }
    if (!visible) continue;
    const body = plainText(value.slice(2));
    let content =
      body.length > MAX_INLINE_CHARS
        ? `: ${JSON.stringify(body.slice(0, MAX_INLINE_CHARS).toWellFormed() + "…")}`
        : value;
    if (!role.startsWith("/") && body && !control && !parent.control && !rendered.includes(body)) {
      // 跨屏长段和拆散的密码以脱敏后的可见正文为准。表单值可能只在可访问性树里。
      if (role === "text") continue;
      content = "";
    }
    const scoped = attributes.replace("[ref=", `[ref=${refPrefix}`);
    const split = ref !== undefined && content.length > 1;
    rows.push({
      key: heading + name + scoped + (split ? "" : content),
      body: split ? content : "",
      ref,
      control,
    });
  }

  // 先为控件的完整名称、状态和引用留位，再按原顺序填入普通节点和内联正文。
  const accepted: string[] = [];
  const refs: string[] = [];
  let remaining = limit + 1;
  let reserved = rows.reduce((n, row) => n + (row.control ? row.key.length + 1 : 0), 0);
  const crowded =
    reserved > 0 &&
    rows.reduce((n, row) => n + row.key.length + row.body.length + 1, 0) > remaining;
  if (reserved > remaining) {
    // 同屏数百个控件时，先省去坐标。仍装不下时从首尾交替留位，避免丢掉表单末尾的提交键。
    const controls = rows.filter((row) => row.control);
    reserved = 0;
    for (let i = 0; i < controls.length; i++) {
      const index = i % 2 === 0 ? i / 2 : controls.length - (i + 1) / 2;
      const row = controls[index]!;
      const compact = row.key.replace(/ \[box=-?\d+,-?\d+,\d+,\d+\](?='?:?$)/, "");
      if (reserved + compact.length + 1 > remaining) {
        row.key = "";
        continue;
      }
      row.key = compact;
      reserved += compact.length + 1;
    }
  }
  for (const { key, body, ref, control } of rows) {
    // 视口本身就超过预算时，去掉已在可见正文中出现的普通文本行。
    if (!key || (crowded && !control && body)) continue;
    const length = key.length + 1;
    if (control) reserved -= length;
    if (length > remaining || (!control && length + reserved > remaining)) continue;
    remaining -= length;
    const includeBody = body.length + reserved <= remaining;
    if (includeBody) remaining -= body.length;
    if (ref) refs.push(ref);
    accepted.push(includeBody ? key + body : key);
  }
  return {
    tree: accepted.join("\n"),
    visibleText: rendered.slice(0, limit).toWellFormed(),
    refs,
  };
}
