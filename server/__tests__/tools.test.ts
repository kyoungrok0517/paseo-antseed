import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeWorkspaceTool,
  parseToolArgumentsStrict,
  resolveWorkspacePathStrict,
} from "../tools";

describe("workspace tools security & edge cases", () => {
  let rootDir: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), "paseo-tools-test-"));
    workspaceDir = path.join(rootDir, "workspace");
    outsideDir = path.join(rootDir, "workspace-evil");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");
    await writeFile(path.join(workspaceDir, "hello.txt"), "line1\nline2\nline3", "utf8");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("blocks .. traversal, absolute paths, sibling prefixes, and symlink escapes", async () => {
    await symlink(path.join(outsideDir, "secret.txt"), path.join(workspaceDir, "link-file.txt"));
    await symlink(outsideDir, path.join(workspaceDir, "link-dir"));

    const controller = new AbortController();

    // Direct escape attempts
    await expect(resolveWorkspacePathStrict(workspaceDir, "../workspace-evil/secret.txt")).rejects.toThrow(
      /escapes workspace/i,
    );
    await expect(resolveWorkspacePathStrict(workspaceDir, "/etc/passwd")).rejects.toThrow(
      /escapes workspace/i,
    );
    await expect(resolveWorkspacePathStrict(workspaceDir, "link-file.txt")).rejects.toThrow(
      /escapes workspace/i,
    );
    await expect(resolveWorkspacePathStrict(workspaceDir, "link-dir/new.txt")).rejects.toThrow(
      /escapes workspace/i,
    );

    // Tool-level enforcement
    const readEscape = await executeWorkspaceTool(
      "read_file",
      { path: "link-file.txt" },
      workspaceDir,
      {},
      controller.signal,
    );
    expect(readEscape.ok).toBe(false);
    expect(readEscape.outputText).not.toContain("TOP_SECRET");

    const writeEscape = await executeWorkspaceTool(
      "write_file",
      { path: "link-dir/pwn.txt", content: "bad" },
      workspaceDir,
      {},
      controller.signal,
    );
    expect(writeEscape.ok).toBe(false);

    const cmdEscape = await executeWorkspaceTool(
      "run_command",
      { command: "pwd", cwd: "../workspace-evil" },
      workspaceDir,
      {},
      controller.signal,
    );
    expect(cmdEscape.ok).toBe(false);

    // Valid nested write inside workspace succeeds
    const validWrite = await executeWorkspaceTool(
      "write_file",
      { path: "nested/dir/ok.txt", content: "safe" },
      workspaceDir,
      {},
      controller.signal,
    );
    expect(validWrite.ok).toBe(true);
    expect(await readFile(path.join(workspaceDir, "nested/dir/ok.txt"), "utf8")).toBe("safe");
  });

  it("preserves literal $ replacement patterns in edit_file", async () => {
    await writeFile(path.join(workspaceDir, "price.txt"), "cost = OLD_VALUE;", "utf8");
    const res = await executeWorkspaceTool(
      "edit_file",
      { path: "price.txt", old_string: "OLD_VALUE", new_string: "$& $$ $1 $`" },
      workspaceDir,
      {},
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    expect(await readFile(path.join(workspaceDir, "price.txt"), "utf8")).toBe(
      "cost = $& $$ $1 $`;",
    );
  });

  it("rejects binary files and files exceeding 2MB in read_file", async () => {
    await writeFile(path.join(workspaceDir, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const binRes = await executeWorkspaceTool(
      "read_file",
      { path: "bin.dat" },
      workspaceDir,
      {},
      new AbortController().signal,
    );
    expect(binRes.ok).toBe(false);
    expect(binRes.errorMessage).toMatch(/binary/i);

    await writeFile(path.join(workspaceDir, "big.txt"), Buffer.alloc(2 * 1024 * 1024 + 10, 65));
    const bigRes = await executeWorkspaceTool(
      "read_file",
      { path: "big.txt" },
      workspaceDir,
      {},
      new AbortController().signal,
    );
    expect(bigRes.ok).toBe(false);
    expect(bigRes.errorMessage).toMatch(/too large/i);
  });

  it("strips ANTSEED_API_KEY and ANTSEED_GATEWAY_KEY from run_command environment", async () => {
    const res = await executeWorkspaceTool(
      "run_command",
      { command: 'printf "%s|%s|%s" "$ANTSEED_API_KEY" "$ANTSEED_GATEWAY_KEY" "$SAFE_VAR"' },
      workspaceDir,
      {
        ANTSEED_API_KEY: "secret-key-1",
        ANTSEED_GATEWAY_KEY: "secret-key-2",
        SAFE_VAR: "visible",
      },
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    expect(res.outputText).toContain("||visible");
    expect(res.outputText).not.toContain("secret-key");
  });

  it("validates tool JSON arguments strictly", () => {
    expect(parseToolArgumentsStrict("")).toEqual({ ok: true, args: {} });
    expect(parseToolArgumentsStrict('{"path":"a.ts"}')).toEqual({
      ok: true,
      args: { path: "a.ts" },
    });
    expect(parseToolArgumentsStrict("{broken").ok).toBe(false);
    expect(parseToolArgumentsStrict("[1,2,3]").ok).toBe(false);
  });

  it("anchors search_files patterns and guards ReDoS in grep_files", async () => {
    await writeFile(path.join(workspaceDir, "app.ts"), "export const x = 1;", "utf8");
    await writeFile(path.join(workspaceDir, "app.ts.bak"), "backup", "utf8");

    const globRes = await executeWorkspaceTool(
      "search_files",
      { pattern: "*.ts" },
      workspaceDir,
      {},
      new AbortController().signal,
    );
    expect(globRes.ok).toBe(true);
    expect(globRes.outputText).toContain("app.ts");
    expect(globRes.outputText).not.toContain("app.ts.bak");

    // Write a pathological ReDoS input that would stall (a+)+$ if compiled as regex
    await writeFile(path.join(workspaceDir, "redos.txt"), `${"a".repeat(40)}!\n(a+)+$ literal`, "utf8");
    const started = Date.now();
    const redosRes = await executeWorkspaceTool(
      "grep_files",
      { query: "(a+)+$" },
      workspaceDir,
      {},
      new AbortController().signal,
    );
    expect(redosRes.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    // Treated as literal search, matching the literal line only
    expect(redosRes.outputText).toContain("redos.txt:2:");
    expect(redosRes.outputText).not.toContain("redos.txt:1:");
  });
});
