import { createFileRoute } from "@tanstack/react-router";

import { PrivacyPolicyPanel } from "../components/settings/PrivacyPolicy";

export const Route = createFileRoute("/_chat/settings/privacy-policy")({
  component: PrivacyPolicyPanel,
});
