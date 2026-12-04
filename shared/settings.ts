import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_ANTSEED_BASE_URL = "http://127.0.0.1:8377";

export const antseedSortBySchema = z.enum(["peers", "price", "name"]);
export type AntseedSortBy = z.infer<typeof antseedSortBySchema>;

export const antseedSettingsSchema = z.object({
  baseUrl: z.string().default(DEFAULT_ANTSEED_BASE_URL),
  apiKey: z.string().default(""),
  defaultModel: z.string().default(""),
  onlyHealthyModels: z.boolean().default(true),
  sortBy: antseedSortBySchema.default("peers"),
  systemPrompt: z.string().default(""),
});

export type AntseedSettings = z.infer<typeof antseedSettingsSchema>;

export const DEFAULT_ANTSEED_SETTINGS: AntseedSettings = antseedSettingsSchema.parse({});

export const antseedSettings = defineSettings({
  id: "antseed",
  scope: "host",
  version: 1,
  schema: antseedSettingsSchema,
});
