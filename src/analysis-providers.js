const PROVIDERS = Object.freeze([
  {
    id: "rea",
    label: "REA",
    kind: "reverse-engineering",
    status: "adapter-foundation",
    local: true,
    capabilities: ["static-analysis", "runtime-evidence", "evidence-bundles", "rl-environments"],
    note: "Optional local adapter boundary; install and execute REA separately from the core service."
  },
  {
    id: "code-map",
    label: "Workspace Code Map",
    kind: "source-analysis",
    status: "available",
    local: true,
    capabilities: ["symbols", "imports", "dependency-edges"],
    note: "Bounded workspace index; parser-specific expansion remains opt-in."
  },
  {
    id: "trellis-2",
    label: "TRELLIS.2",
    kind: "3d-generation",
    status: "planned",
    local: true,
    capabilities: ["image-to-3d", "text-to-3d"],
    note: "Planned GPU-backed provider; no model is downloaded or executed by this service."
  }
]);

export function listAnalysisProviders() {
  return PROVIDERS.map((provider) => ({ ...provider, capabilities: [...provider.capabilities] }));
}

export function getAnalysisProvider(id) {
  const wanted = String(id || "").trim().toLowerCase();
  return listAnalysisProviders().find((provider) => provider.id === wanted) || null;
}
