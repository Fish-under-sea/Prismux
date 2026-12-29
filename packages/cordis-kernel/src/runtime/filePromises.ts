import * as NodeFSP from "node:fs/promises";
import { scoped } from "./fileScope.js";

export const constants = NodeFSP.constants;
export const access = scoped(NodeFSP.access, "read");
export const lstat = scoped(NodeFSP.lstat, "read");
export const readFile = scoped(NodeFSP.readFile, "read");
export const readdir = scoped(NodeFSP.readdir, "read");
export const realpath = scoped(NodeFSP.realpath, "read");
export const stat = scoped(NodeFSP.stat, "read");
export const appendFile = scoped(NodeFSP.appendFile, "write");
export const rm = scoped(NodeFSP.rm, "write");
export const rmdir = scoped(NodeFSP.rmdir, "write");
export const unlink = scoped(NodeFSP.unlink, "write");
export const writeFile = scoped(NodeFSP.writeFile, "write");
export const mkdir = scoped(NodeFSP.mkdir, "mkdir");
export const rename = scoped(NodeFSP.rename, "rename");
export const copyFile = scoped(NodeFSP.copyFile, "copy");

export default Object.freeze({
  constants,
  access,
  lstat,
  readFile,
  readdir,
  realpath,
  stat,
  appendFile,
  rm,
  rmdir,
  unlink,
  writeFile,
  mkdir,
  rename,
  copyFile,
});
