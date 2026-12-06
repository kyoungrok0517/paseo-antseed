import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore, type PersistedSession } from "../session-store";

describe("SessionStore", () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-store-test-"));
    store = new SessionStore(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("serializes concurrent saves without colliding on temp files", async () => {
    const base: PersistedSession = {
      version: 1,
      id: "sess_concurrent",
      cwd: tmpDir,
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turns: [],
    };

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.save({ ...base, title: `rev-${idx}`, updatedAt: new Date().toISOString() }),
      ),
    );

    const loaded = await store.load("sess_concurrent");
    expect(loaded?.title).toBe("rev-11");
  });

  it("tolerates malformed turns in list() query search", async () => {
    await writeFile(
      path.join(tmpDir, "bad_turn.json"),
      JSON.stringify({
        version: 1,
        id: "bad_turn",
        cwd: tmpDir,
        title: "Recoverable",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        turns: [{ userText: null }, null, { userText: "findme" }],
      }),
      "utf8",
    );

    const listed = await store.list({ query: "findme" });
    expect(listed.map((s) => s.id)).toEqual(["bad_turn"]);
  });
});
