import * as NodeFS from "node:fs";
import * as promises from "./filePromises.js";
import { scoped } from "./fileScope.js";

export { promises };
export const constants = NodeFS.constants;
export const access = scoped(NodeFS.access, "read");
export const accessSync = scoped(NodeFS.accessSync, "read");
export const lstat = scoped(NodeFS.lstat, "read");
export const lstatSync = scoped(NodeFS.lstatSync, "read");
export const readFile = scoped(NodeFS.readFile, "read");
export const readFileSync = scoped(NodeFS.readFileSync, "read");
export const readdir = scoped(NodeFS.readdir, "read");
export const readdirSync = scoped(NodeFS.readdirSync, "read");
export const realpath = scoped(NodeFS.realpath, "read");
export const realpathSync = scoped(NodeFS.realpathSync, "read");
export const stat = scoped(NodeFS.stat, "read");
export const statSync = scoped(NodeFS.statSync, "read");
export const appendFile = scoped(NodeFS.appendFile, "write");
export const appendFileSync = scoped(NodeFS.appendFileSync, "write");
export const rm = scoped(NodeFS.rm, "write");
export const rmSync = scoped(NodeFS.rmSync, "write");
export const rmdir = scoped(NodeFS.rmdir, "write");
export const rmdirSync = scoped(NodeFS.rmdirSync, "write");
export const unlink = scoped(NodeFS.unlink, "write");
export const unlinkSync = scoped(NodeFS.unlinkSync, "write");
export const writeFile = scoped(NodeFS.writeFile, "write");
export const writeFileSync = scoped(NodeFS.writeFileSync, "write");
export const mkdir = scoped(NodeFS.mkdir, "mkdir");
export const mkdirSync = scoped(NodeFS.mkdirSync, "mkdir");
export const rename = scoped(NodeFS.rename, "rename");
export const renameSync = scoped(NodeFS.renameSync, "rename");
export const copyFile = scoped(NodeFS.copyFile, "copy");
export const copyFileSync = scoped(NodeFS.copyFileSync, "copy");
export const existsSync = scoped(NodeFS.existsSync, "read");

export default Object.freeze({
  constants,
  promises,
  access,
  accessSync,
  lstat,
  lstatSync,
  readFile,
  readFileSync,
  readdir,
  readdirSync,
  realpath,
  realpathSync,
  stat,
  statSync,
  appendFile,
  appendFileSync,
  rm,
  rmSync,
  rmdir,
  rmdirSync,
  unlink,
  unlinkSync,
  writeFile,
  writeFileSync,
  mkdir,
  mkdirSync,
  rename,
  renameSync,
  copyFile,
  copyFileSync,
  existsSync,
});
