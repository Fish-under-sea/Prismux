import * as NodePath from "node:path";

const { isAbsolute, relative, sep } = NodePath;

// 调用方先按用途解析真实路径或拒绝链接。此处只比较路径段，避免误认同前缀的相邻目录。
export function containsPath(root: string, candidate: string, includeRoot = false): boolean {
  const rel = relative(root, candidate);
  return (
    (includeRoot || rel !== "") && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)
  );
}
