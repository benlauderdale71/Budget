import { expect,it,vi } from "vitest";
import { providerCatalog } from "../src/content.js";
it("reports configured adapters separately from live enrollment and withholds credentials",()=>{
  try {
    for(const key of ["RENTCAST_API_KEY","MARKETCHECK_API_KEY","ASSET_VISION_OPENAI_API_KEY","BUDGETCENTS_PROVIDER_KEY","BUDGETCENTS_LITHIC_MODE"])vi.stubEnv(key,"");
    const states=()=>Object.fromEntries(providerCatalog().map(p=>[p.id,p.status]));
    expect(states()).toMatchObject({property:"needs_configuration",vehicle:"needs_configuration",credit:"needs_configuration",tax:"needs_configuration","asset-vision":"needs_configuration","envelope-card":"needs_configuration"});
    vi.stubEnv("RENTCAST_API_KEY","test-fixture-secret");
    expect(states().property).toBe("configured");
    expect(JSON.stringify(providerCatalog())).not.toContain("test-fixture-secret");
  }finally{vi.unstubAllEnvs();}
});
