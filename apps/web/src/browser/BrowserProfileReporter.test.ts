import type { EnvironmentServerConfig } from "@prismux/client-runtime/connection";
import { EnvironmentId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";
import { readRecordingCursorTheme } from "./annotationTheme";

import {
  type ProfileReport,
  type ReportedProfiles,
  takeDueProfileReports,
} from "./BrowserProfileReporter";

const first = EnvironmentId.make("environment-1");
const second = EnvironmentId.make("environment-2");
const config = (label: string) => ({ label }) as unknown as EnvironmentServerConfig;
const input = (recordingFrameRate: number) =>
  ({ profiles: [], defaultProfileId: "default", recordingFrameRate }) as unknown as ProfileReport;

describe("takeDueProfileReports", () => {
  it("只向录屏传递规范化的强调色，缺失对比色时复用主题的墨色算法", () => {
    const read = (primary: string, ink = "") =>
      readRecordingCursorTheme({
        getPropertyValue: (name) => (name === "--pmx-accent" ? primary : ink),
      });
    expect(read("var(--unrelated)")).toBeUndefined();
    expect(read("#FE0")).toEqual({ primary: "#ffee00", primaryForeground: "#000000" });
    expect(read("#103", "#FFF")).toEqual({ primary: "#110033", primaryForeground: "#ffffff" });
  });
  it("reports each environment once per config and input", () => {
    const reported: ReportedProfiles = new Map();
    const configA = config("a");
    const configB = config("b");
    const settings = input(10);
    const targets = new Map([
      [first, configA],
      [second, configB],
    ]);

    expect(takeDueProfileReports(reported, targets, settings)).toEqual([first, second]);
    expect(takeDueProfileReports(reported, new Map(targets), settings)).toEqual([]);

    const restarted = config("a-restarted");
    expect(
      takeDueProfileReports(
        reported,
        new Map([
          [first, restarted],
          [second, configB],
        ]),
        settings,
      ),
    ).toEqual([first]);
  });

  it("只在录屏强调色或对比描边变化时重新上报", () => {
    const reported: ReportedProfiles = new Map();
    const targets = new Map([[first, config("a")]]);
    const settings = input(30);
    const theme = { primary: "#cf295a", primaryForeground: "#ffffff" };
    const report = (recordingCursorTheme: typeof theme) =>
      takeDueProfileReports(reported, targets, { ...settings, recordingCursorTheme });
    takeDueProfileReports(reported, targets, settings);
    expect(report(theme)).toEqual([first]);
    expect(report({ ...theme })).toEqual([]);
    expect(report({ ...theme, primary: "#e9b032" })).toEqual([first]);
    expect(report({ primary: "#e9b032", primaryForeground: "#000000" })).toEqual([first]);
    expect(takeDueProfileReports(reported, targets, settings)).toEqual([first]);
  });

  it("reports every target again when the profile settings change", () => {
    const reported: ReportedProfiles = new Map();
    const targets = new Map([
      [first, config("a")],
      [second, config("b")],
    ]);
    takeDueProfileReports(reported, targets, input(10));

    expect(takeDueProfileReports(reported, targets, input(30))).toEqual([first, second]);
  });

  it("reports an environment again once it becomes operable again", () => {
    const reported: ReportedProfiles = new Map();
    const configA = config("a");
    const settings = input(10);
    takeDueProfileReports(reported, new Map([[first, configA]]), settings);

    expect(takeDueProfileReports(reported, new Map(), settings)).toEqual([]);
    expect(takeDueProfileReports(reported, new Map([[first, configA]]), settings)).toEqual([first]);
  });
});
