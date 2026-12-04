import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const testConnectionRpc = defineRpc({
  name: "antseed.test_connection",
  input: z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    baseUrl: z.string(),
    modelCount: z.number(),
    healthyModelCount: z.number(),
    latencyMs: z.number(),
    sampleModels: z.array(z.string()),
    error: z.string().optional(),
  }),
});
