import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "supercli-plan",
    compatibilityDate: "2026-12-01",
    workersDev: false,
    previewUrls: false,
    domains: ["plan.supercli.site"],
    assets: { notFoundHandling: "single-page-application" },
  },
});
