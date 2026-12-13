/** First load is a baseline, not a new arrival. Polling never reopens a dismissed pane. */
export type ArtifactSnapshot = { key: string; plans: string[]; versions: string[] };
export function artifactArrival(previous: ArtifactSnapshot | undefined, next: ArtifactSnapshot) {
  if (!previous || previous.key !== next.key) return undefined;
  const version = next.versions.filter(id => !previous.versions.includes(id)).at(-1);
  if (version) return { kind: "result" as const, id: version };
  const plan = next.plans.filter(id => !previous.plans.includes(id)).at(-1);
  return plan ? { kind: "plan" as const, id: plan } : undefined;
}
