import test from "node:test";
import assert from "node:assert/strict";
import { getAnalysisProvider, listAnalysisProviders } from "../src/analysis-providers.js";

test("analysis provider registry exposes bounded optional providers", () => {
  const providers = listAnalysisProviders();
  assert.ok(providers.some((provider) => provider.id === "rea" && provider.status === "adapter-foundation"));
  assert.ok(providers.some((provider) => provider.id === "code-map" && provider.status === "available"));
  assert.equal(getAnalysisProvider("TRELLIS-2")?.status, "planned");
  providers[0].capabilities.push("mutated");
  assert.equal(listAnalysisProviders()[0].capabilities.includes("mutated"), false);
});
