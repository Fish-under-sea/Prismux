import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Returns true only when `targetPath` resolves strictly inside `parentDir`
 * (preventing path-traversal escapes such as `..` or sibling prefixes).
 */
export function isPathStrictlyInside(targetPath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Returns true only when `filePath` exists as a regular file and is NOT a symlink.
 */
export function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Returns true only when `dirPath` exists as a real directory and is NOT a symlink.
 */
export function isNonSymlinkDirectory(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}
