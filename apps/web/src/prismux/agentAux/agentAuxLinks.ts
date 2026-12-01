export function parseSidecarSwarmLink(href: string): { readonly swarmPath: string } | null {
  const trimmed = href.trim();
  if (!/^sidecar:\/\/swarm(?:\/|$|\?)/i.test(trimmed)) return null;
  return { swarmPath: trimmed.slice("sidecar://swarm".length) };
}
