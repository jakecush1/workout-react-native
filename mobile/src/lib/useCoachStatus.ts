import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { aiHeaders, useAiSettings } from "./aiSettings";
import type { CoachStatus } from "./types";

/**
 * Whether AI can answer right now for what is selected in the AI coach settings, and what would answer.
 * The key carries the provider and the settings revision, so linking, switching or unlinking refetches.
 */
export function useCoachStatus() {
  const { loaded, provider, revision } = useAiSettings();
  return useQuery({
    queryKey: ["coachStatus", provider ?? "app", revision],
    queryFn: () => api.get<CoachStatus>("/coach/status", { headers: aiHeaders() }),
    // Until the saved settings are read we don't know whether a linked account has to go along.
    enabled: loaded,
  });
}
