import { msg } from "gt-react";
import type { AdvertisedEndpoint, DesktopServerExposureState } from "@prismux/core-contracts";

import { AndroidIcon, AppleIcon } from "../Icons";

export const MOBILE_APP_STORES = [
  {
    id: "ios",
    label: msg("iPhone and iPad"),
    store: "App Store",
    url: "https://github.com/Fish-under-sea/Prismux/releases",
    Icon: AppleIcon,
  },
  {
    id: "android",
    label: "Android",
    store: "Google Play",
    url: "https://github.com/Fish-under-sea/Prismux/releases",
    Icon: AndroidIcon,
  },
] as const;

export interface MobileWebEndpointOption {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly kind: "tailscale" | "lan" | "origin";
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.startsWith("127.")
  );
}

function isShareableWebUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function resolveMobileWebEndpoints(input: {
  readonly exposureState?: DesktopServerExposureState | null;
  readonly advertisedEndpoints?: ReadonlyArray<AdvertisedEndpoint>;
  readonly directEndpoints?: ReadonlyArray<
    string | { readonly kind?: string; readonly httpBaseUrl: string }
  > | null;
  readonly currentOrigin?: string | null;
}): ReadonlyArray<MobileWebEndpointOption> {
  const seen = new Set<string>();
  const results: MobileWebEndpointOption[] = [];

  const pushUnique = (option: MobileWebEndpointOption) => {
    const normalized = option.url.replace(/\/+$/, "");
    if (!isShareableWebUrl(normalized) || seen.has(normalized)) return;
    seen.add(normalized);
    results.push({ ...option, url: normalized });
  };

  for (const endpoint of input.advertisedEndpoints ?? []) {
    if (endpoint.status !== "available") continue;
    const isTailscale =
      endpoint.provider.kind === "private-network" ||
      endpoint.provider.id.toLowerCase().includes("tailscale") ||
      endpoint.label.toLowerCase().includes("tailscale") ||
      endpoint.httpBaseUrl.includes(".ts.net");
    if (!isTailscale && input.exposureState?.mode === "local-only") continue;
    pushUnique({
      id: endpoint.id,
      label: endpoint.label || (isTailscale ? "Tailscale HTTPS" : "LAN"),
      url: endpoint.httpBaseUrl,
      kind: isTailscale ? "tailscale" : "lan",
    });
  }

  if (input.exposureState?.mode === "network-accessible" && input.exposureState.endpointUrl) {
    pushUnique({
      id: "exposure-endpoint",
      label: "LAN",
      url: input.exposureState.endpointUrl,
      kind: "lan",
    });
  }

  for (const entry of input.directEndpoints ?? []) {
    const url = typeof entry === "string" ? entry : entry.httpBaseUrl;
    const isTailnet =
      (typeof entry !== "string" && entry.kind === "tailnet") || url.includes(".ts.net");
    if (input.exposureState?.mode === "local-only" && !isTailnet) continue;
    pushUnique({
      id: `direct-${url}`,
      label: isTailnet ? "Tailscale" : "LAN",
      url,
      kind: isTailnet ? "tailscale" : "lan",
    });
  }

  if (results.length === 0 && input.currentOrigin) {
    pushUnique({
      id: "current-origin",
      label: "Web",
      url: input.currentOrigin,
      kind: "origin",
    });
  }

  return results;
}
