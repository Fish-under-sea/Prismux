// @effect-diagnostics nodeBuiltinImport:off
// 运行期基于当前最新 SQLite Schema 动态生成桌面启动冒烟夹具库，替代原入库的静态二进制 statev2.sqlite。
export {
  createDesktopLaunchFixtureDatabase as createDesktopLaunchFixtureDb,
  DESKTOP_LAUNCH_FIXTURE_CONSTANTS,
} from "../../../apps/server/src/persistence/DesktopLaunchFixture.ts";
