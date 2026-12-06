import type { ProviderMetric, ProviderUsage } from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChatContentPart } from "./antseed-client";

export interface PersistedTurn {
  turnId: string;
  userMessageId: string;
  clientMessageId?: string;
  userText: string;
  userContent: string | ChatContentPart[];
  assistantMessageId: string;
  assistantText: string;
  reasoningId?: string;
  reasoningText?: string;
  model: string;
  metrics?: ProviderMetric[];
  usage?: ProviderUsage;
  createdAt: string;
}

export interface PersistedSession {
  version: 1;
  id: string;
  cwd: string;
  title?: string;
  model?: string;
  mode?: string;
  thinkingOption?: string;
  peer?: string;
  temperature?: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  turns: PersistedTurn[];
}

export function defaultSessionStoreDir(): string {
  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "paseo-antseed", "sessions");
}

function sanitizeSessionId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
}

export class SessionStore {
  private readonly dir: string;
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(dir = defaultSessionStoreDir()) {
    this.dir = dir;
  }

  private filePath(id: string): string {
    return path.join(this.dir, `${sanitizeSessionId(id)}.json`);
  }

  async save(session: PersistedSession): Promise<void> {
    const key = sanitizeSessionId(session.id);
    const snapshot = JSON.stringify(session, null, 2);
    const prev = this.writeQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const target = this.filePath(session.id);
        const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
          await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
          await rename(tmp, target);
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
      });

    this.writeQueues.set(key, next);
    try {
      await next;
    } finally {
      if (this.writeQueues.get(key) === next) {
        this.writeQueues.delete(key);
      }
    }
  }

  async load(id: string): Promise<PersistedSession | null> {
    try {
      const raw = await readFile(this.filePath(id), "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSession>;
      if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.turns)) {
        return null;
      }
      return {
        version: 1,
        id: parsed.id,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
        title: typeof parsed.title === "string" ? parsed.title : undefined,
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
        thinkingOption: typeof parsed.thinkingOption === "string" ? parsed.thinkingOption : undefined,
        peer: typeof parsed.peer === "string" ? parsed.peer : undefined,
        temperature: typeof parsed.temperature === "string" ? parsed.temperature : undefined,
        archived: parsed.archived === true,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
        turns: parsed.turns,
      };
    } catch {
      return null;
    }
  }

  async list(options?: { cwd?: string; query?: string; limit?: number }): Promise<PersistedSession[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }

    const sessions: PersistedSession[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -5);
      const session = await this.load(id);
      if (!session || session.archived) continue;
      if (options?.cwd && session.cwd !== options.cwd) continue;
      if (options?.query) {
        const q = options.query.toLowerCase();
        const titleHit = (session.title ?? "").toLowerCase().includes(q);
        const turnHit = session.turns.some(
          (t) =>
            (typeof t?.userText === "string" && t.userText.toLowerCase().includes(q)) ||
            (typeof t?.assistantText === "string" && t.assistantText.toLowerCase().includes(q)),
        );
        if (!titleHit && !turnHit) continue;
      }
      sessions.push(session);
    }

    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (options?.limit && options.limit > 0) {
      return sessions.slice(0, options.limit);
    }
    return sessions;
  }

  async setArchived(id: string, archived: boolean): Promise<boolean> {
    const existing = await this.load(id);
    if (!existing) return false;
    existing.archived = archived;
    existing.updatedAt = new Date().toISOString();
    await this.save(existing);
    return true;
  }

  async revertToTurn(id: string, turnId: string): Promise<PersistedSession | null> {
    const existing = await this.load(id);
    if (!existing) return null;
    const index = existing.turns.findIndex((turn) => turn.turnId === turnId);
    if (index === -1) return null;
    existing.turns = existing.turns.slice(0, index);
    existing.updatedAt = new Date().toISOString();
    await this.save(existing);
    return existing;
  }
}
