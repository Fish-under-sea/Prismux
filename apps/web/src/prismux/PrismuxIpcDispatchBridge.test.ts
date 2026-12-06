import { describe, expect, it } from "vite-plus/test";
import {
  isAntigravityDispatchProvider,
  PrismuxIpcDispatchBridge,
} from "./PrismuxIpcDispatchBridge";

describe("PrismuxIpcDispatchBridge (Chief v5 subscription guard listener)", () => {
  it("recognizes Antigravity provider aliases accurately without false positives", () => {
    expect(isAntigravityDispatchProvider("antigravity")).toBe(true);
    expect(isAntigravityDispatchProvider("agy")).toBe(true);
    expect(isAntigravityDispatchProvider("personal-agy")).toBe(true);
    expect(isAntigravityDispatchProvider("codex")).toBe(false);
    expect(isAntigravityDispatchProvider("claudeAgent")).toBe(false);
    expect(isAntigravityDispatchProvider(null)).toBe(false);
  });

  it("exports lightweight subscription guard listener component", () => {
    expect(typeof PrismuxIpcDispatchBridge).toBe("function");
  });
});
