import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const connectionModeSchema = z.enum(["gateway", "buyer_direct", "unknown"]);
export type AntseedConnectionMode = z.infer<typeof connectionModeSchema>;

export const testConnectionRpc = defineRpc({
  name: "antseed.test_connection",
  input: z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    baseUrl: z.string(),
    connectionMode: connectionModeSchema,
    keyLabel: z.string().optional(),
    workspaceName: z.string().optional(),
    modelCount: z.number(),
    healthyModelCount: z.number(),
    latencyMs: z.number(),
    sampleModels: z.array(z.string()),
    warning: z.string().optional(),
    error: z.string().optional(),
  }),
});
