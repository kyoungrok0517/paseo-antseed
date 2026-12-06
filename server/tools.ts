import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  ProviderMode,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OpenAiToolDefinition } from "./antseed-client";

export type AntseedModeId = "ask" | "plan" | "accept-edits" | "full-access" | "chat";

export const ANTSEED_MODES: readonly ProviderMode[] = [
  {
    id: "ask",
    label: "Always Ask",
    description: "Read files freely; ask permission before editing files or running commands",
    icon: "Shield",
    colorTier: "safe",
  },
  {
    id: "plan",
    label: "Plan Mode",
    description: "Analyze the codebase with read-only tools without making edits or running commands",
    icon: "ShieldEllipsis",
    colorTier: "planning",
  },
  {
    id: "accept-edits",
    label: "Accept File Edits",
    description: "Automatically approve file edits and writes; ask before running shell commands",
    icon: "ShieldPlus",
    colorTier: "moderate",
  },
  {
    id: "full-access",
    label: "Full Access",
    description: "Edit files and run shell commands automatically without prompting",
    icon: "ShieldOff",
    colorTier: "dangerous",
    isUnattended: true,
  },
  {
    id: "chat",
    label: "Chat Only",
    description: "Pure conversational chat without workspace tools",
    icon: "MessageSquare",
    colorTier: "safe",
  },
];

export function isAntseedModeId(value: string): value is AntseedModeId {
  return ANTSEED_MODES.some((m) => m.id === value);
}

const READ_ONLY_TOOL_NAMES = new Set(["read_file", "list_dir", "search_files", "grep_files"]);
const EDIT_TOOL_NAMES = new Set(["write_file", "edit_file"]);
const SHELL_TOOL_NAMES = new Set(["run_command"]);

const SENSITIVE_ENV_KEYS = new Set(["ANTSEED_API_KEY", "ANTSEED_GATEWAY_KEY"]);

const ALL_TOOLS: readonly OpenAiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the text contents of a file inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path inside the workspace (relative or absolute)" },
          offset: { type: "number", description: "1-based starting line number (optional)" },
          limit: { type: "number", description: "Maximum number of lines to read (default 200, max 400)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirectories inside a workspace directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path inside workspace (defaults to workspace root)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Find files in the workspace whose relative path matches a pattern or substring.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob (e.g. '*.ts') or substring to match file paths" },
          path: { type: "string", description: "Optional starting subdirectory inside workspace" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_files",
      description: "Search file contents in the workspace for a text or regex pattern.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text or regular expression to search for" },
          path: { type: "string", description: "Optional starting file or subdirectory inside workspace" },
          case_sensitive: { type: "boolean", description: "Whether the search is case-sensitive (default false)" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file inside the workspace with the specified UTF-8 text content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path inside the workspace" },
          content: { type: "string", description: "Full file content to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace an exact string occurrence inside an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path inside the workspace" },
          old_string: { type: "string", description: "Exact text to replace" },
          new_string: { type: "string", description: "Replacement text" },
          replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring a unique match" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command in the workspace directory and return stdout/stderr and exit code.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
          cwd: { type: "string", description: "Working directory inside workspace (defaults to workspace root)" },
          timeout_ms: { type: "number", description: "Timeout in milliseconds (default 30000, max 120000)" },
        },
        required: ["command"],
      },
    },
  },
];

export function toolsForMode(mode: AntseedModeId): readonly OpenAiToolDefinition[] {
  if (mode === "chat") return [];
  if (mode === "plan") {
    return ALL_TOOLS.filter((tool) => READ_ONLY_TOOL_NAMES.has(tool.function.name));
  }
  return ALL_TOOLS;
}

export function modeSystemInstruction(mode: AntseedModeId, cwd: string): string | undefined {
  if (mode === "chat") return undefined;
  if (mode === "plan") {
    return `You are running in Plan Mode inside workspace \`${cwd}\`. You have read-only inspection tools only. Inspect the workspace as needed and present a clear plan without modifying files or executing commands.`;
  }
  return `You are running as a coding assistant inside workspace \`${cwd}\`. Use the available workspace tools when the user asks you to inspect, edit, or run code in this repository.`;
}

export function requiresPermission(mode: AntseedModeId, toolName: string): boolean {
  if (READ_ONLY_TOOL_NAMES.has(toolName)) return false;
  if (mode === "full-access") return false;
  if (mode === "accept-edits") return SHELL_TOOL_NAMES.has(toolName);
  return EDIT_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(toolName);
}

export function isToolAllowedInMode(mode: AntseedModeId, toolName: string): boolean {
  if (mode === "chat") return false;
  if (mode === "plan") return READ_ONLY_TOOL_NAMES.has(toolName);
  return (
    READ_ONLY_TOOL_NAMES.has(toolName) ||
    EDIT_TOOL_NAMES.has(toolName) ||
    SHELL_TOOL_NAMES.has(toolName)
  );
}

export type ParsedToolArguments =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

export function parseToolArgumentsStrict(raw: string): ParsedToolArguments {
  if (!raw.trim()) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object" };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON tool arguments: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  const parsed = parseToolArgumentsStrict(raw);
  return parsed.ok ? parsed.args : {};
}

function isPathWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveDisplayPath(cwd: string, inputPath: string | undefined): string {
  const base = path.resolve(cwd || process.cwd());
  if (!inputPath || !inputPath.trim()) return base;
  return path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(base, inputPath);
}

async function resolveClosestExistingRealpath(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      const real = await realpath(current);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve a tool path strictly confined within the session workspace (`realpath`-verified
 * so neither `..` traversal nor symlinks inside the workspace can escape).
 */
export async function resolveWorkspacePathStrict(
  cwd: string,
  inputPath: string | undefined,
): Promise<string> {
  const rawBase = path.resolve(cwd || process.cwd());
  const realBase = await realpath(rawBase).catch(() => rawBase);
  const candidate =
    !inputPath || !inputPath.trim()
      ? rawBase
      : path.isAbsolute(inputPath)
        ? path.resolve(inputPath)
        : path.resolve(rawBase, inputPath);

  if (!isPathWithinRoot(rawBase, candidate) && !isPathWithinRoot(realBase, candidate)) {
    throw new Error(`Path escapes workspace root: ${inputPath ?? candidate}`);
  }

  const resolvedReal = await resolveClosestExistingRealpath(candidate);
  if (!isPathWithinRoot(realBase, resolvedReal)) {
    throw new Error(`Path escapes workspace root via symlink: ${inputPath ?? candidate}`);
  }

  return resolvedReal;
}

export function buildRunningToolDetail(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
): ProviderToolCallDetail {
  switch (name) {
    case "read_file":
      return {
        type: "read",
        filePath: resolveDisplayPath(cwd, typeof args.path === "string" ? args.path : ""),
        ...(typeof args.offset === "number" && Number.isFinite(args.offset) ? { offset: args.offset } : {}),
        ...(typeof args.limit === "number" && Number.isFinite(args.limit) ? { limit: args.limit } : {}),
      };
    case "write_file":
      return {
        type: "write",
        filePath: resolveDisplayPath(cwd, typeof args.path === "string" ? args.path : ""),
        ...(typeof args.content === "string" ? { content: args.content } : {}),
      };
    case "edit_file":
      return {
        type: "edit",
        filePath: resolveDisplayPath(cwd, typeof args.path === "string" ? args.path : ""),
        ...(typeof args.old_string === "string" ? { oldString: args.old_string } : {}),
        ...(typeof args.new_string === "string" ? { newString: args.new_string } : {}),
      };
    case "list_dir":
      return {
        type: "search",
        toolName: "glob",
        query: typeof args.path === "string" && args.path.trim() ? args.path : ".",
      };
    case "search_files":
      return {
        type: "search",
        toolName: "glob",
        query: typeof args.pattern === "string" ? args.pattern : "*",
      };
    case "grep_files":
      return {
        type: "search",
        toolName: "grep",
        query: typeof args.query === "string" ? args.query : "",
      };
    case "run_command":
      return {
        type: "shell",
        command: typeof args.command === "string" ? args.command : "",
        cwd: resolveDisplayPath(cwd, typeof args.cwd === "string" ? args.cwd : undefined),
      };
    default:
      return { type: "unknown", input: args as Record<string, never>, output: null };
  }
}

export interface ToolExecutionResult {
  ok: boolean;
  outputText: string;
  detail: ProviderToolCallDetail;
  errorMessage?: string;
}

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"]);
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_FILE_SIZE = 2 * 1024 * 1024;
const MAX_GREP_PATTERN_LENGTH = 256;
const MAX_COMMAND_OUTPUT = 32 * 1024;

function globToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___GLOBSTAR___/g, ".*");
  const prefix = normalized.includes("/") ? "^" : "(?:^|/)";
  return new RegExp(`${prefix}${escaped}$`, "i");
}

async function walkFiles(
  rootDir: string,
  maxFiles: number,
  signal: AbortSignal,
): Promise<string[]> {
  const results: string[] = [];
  const queue: string[] = [rootDir];

  while (queue.length > 0 && results.length < maxFiles) {
    if (signal.aborted) break;
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  return results;
}

function buildSanitizedCommandEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, val] of Object.entries({ ...process.env, ...env })) {
    if (val === undefined || SENSITIVE_ENV_KEYS.has(key)) continue;
    merged[key] = val;
  }
  return merged;
}

export async function executeWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  try {
    switch (name) {
      case "read_file": {
        const rawPath = typeof args.path === "string" ? args.path : "";
        if (!rawPath) throw new Error("Missing required argument: path");
        const filePath = await resolveWorkspacePathStrict(cwd, rawPath);
        const info = await stat(filePath);
        if (info.isDirectory()) {
          throw new Error(`Path is a directory, not a file: ${rawPath}`);
        }
        if (info.size > MAX_READ_FILE_SIZE) {
          throw new Error(
            `File is too large to read (${info.size} bytes; max ${MAX_READ_FILE_SIZE} bytes). Use grep_files or run_command instead.`,
          );
        }
        const raw = await readFile(filePath, "utf8");
        if (raw.includes("\0")) {
          throw new Error(`Refusing to read binary file: ${rawPath}`);
        }
        const allLines = raw.split(/\r?\n/);
        const rawOffset =
          typeof args.offset === "number" && Number.isFinite(args.offset)
            ? Math.floor(args.offset)
            : 1;
        const rawLimit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.floor(args.limit)
            : 200;
        const offset = Math.max(1, rawOffset);
        const limit = Math.min(400, Math.max(1, rawLimit));
        const slice = allLines.slice(offset - 1, offset - 1 + limit);
        let content = slice.map((line, idx) => `${offset + idx}: ${line}`).join("\n");
        if (content.length > MAX_READ_BYTES) {
          content = `${content.slice(0, MAX_READ_BYTES)}\n... [truncated]`;
        }
        const header = `Showing lines ${offset}-${Math.min(allLines.length, offset + slice.length - 1)} of ${allLines.length}`;
        return {
          ok: true,
          outputText: `${header}\n${content}`,
          detail: { type: "read", filePath, content, offset, limit },
        };
      }

      case "list_dir": {
        const dirPath = await resolveWorkspacePathStrict(
          cwd,
          typeof args.path === "string" ? args.path : undefined,
        );
        const entries = await readdir(dirPath, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const limited = entries.slice(0, 200);
        const filePaths = limited.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return {
          ok: true,
          outputText: filePaths.join("\n") || "(empty directory)",
          detail: {
            type: "search",
            toolName: "glob",
            query: typeof args.path === "string" && args.path.trim() ? args.path : ".",
            filePaths,
            numFiles: filePaths.length,
            truncated: entries.length > limited.length,
          },
        };
      }

      case "search_files": {
        const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
        if (!pattern) throw new Error("Missing required argument: pattern");
        const startDir = await resolveWorkspacePathStrict(
          cwd,
          typeof args.path === "string" ? args.path : undefined,
        );
        const startedAt = Date.now();
        const allFiles = await walkFiles(startDir, 4_000, signal);
        const matcher = /[*?]/.test(pattern) ? globToRegex(pattern) : null;
        const lowerPattern = pattern.toLowerCase();
        const matches: string[] = [];
        for (const full of allFiles) {
          const rel = path.relative(startDir, full).replace(/\\/g, "/");
          const hit = matcher ? matcher.test(rel) : rel.toLowerCase().includes(lowerPattern);
          if (hit) {
            matches.push(rel);
            if (matches.length >= 200) break;
          }
        }
        return {
          ok: true,
          outputText: matches.join("\n") || "No matching files found.",
          detail: {
            type: "search",
            toolName: "glob",
            query: pattern,
            filePaths: matches,
            numFiles: matches.length,
            durationMs: Date.now() - startedAt,
          },
        };
      }

      case "grep_files": {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query) throw new Error("Missing required argument: query");
        const caseSensitive = args.case_sensitive === true;
        const startPath = await resolveWorkspacePathStrict(
          cwd,
          typeof args.path === "string" ? args.path : undefined,
        );
        const startedAt = Date.now();

        let regex: RegExp;
        const looksComplex = query.length > MAX_GREP_PATTERN_LENGTH || /(\([^)]*[+*][^)]*\))[+*{]/.test(query);
        if (looksComplex) {
          const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          regex = new RegExp(escaped, caseSensitive ? "g" : "gi");
        } else {
          try {
            regex = new RegExp(query, caseSensitive ? "g" : "gi");
          } catch {
            const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            regex = new RegExp(escaped, caseSensitive ? "g" : "gi");
          }
        }

        const st = await stat(startPath);
        const files = st.isFile() ? [startPath] : await walkFiles(startPath, 2_000, signal);
        const baseForRel = st.isFile() ? cwd : startPath;
        const hitLines: string[] = [];
        const matchedFiles = new Set<string>();

        for (const file of files) {
          if (signal.aborted || hitLines.length >= 100) break;
          let info;
          try {
            info = await stat(file);
          } catch {
            continue;
          }
          if (info.size > 512 * 1024) continue;
          let text: string;
          try {
            text = await readFile(file, "utf8");
          } catch {
            continue;
          }
          if (text.includes("\0")) continue;
          const lines = text.split(/\r?\n/);
          const rel = path.relative(baseForRel, file) || path.basename(file);
          for (let i = 0; i < lines.length; i += 1) {
            regex.lastIndex = 0;
            if (regex.test(lines[i]!)) {
              matchedFiles.add(rel);
              hitLines.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 240)}`);
              if (hitLines.length >= 100) break;
            }
          }
        }

        const content = hitLines.join("\n") || "No matches found.";
        return {
          ok: true,
          outputText: content,
          detail: {
            type: "search",
            toolName: "grep",
            query,
            content,
            filePaths: [...matchedFiles],
            numFiles: matchedFiles.size,
            numMatches: hitLines.length,
            durationMs: Date.now() - startedAt,
            truncated: hitLines.length >= 100,
          },
        };
      }

      case "write_file": {
        const rawPath = typeof args.path === "string" ? args.path : "";
        const content = typeof args.content === "string" ? args.content : undefined;
        if (!rawPath || content === undefined) {
          throw new Error("Missing required arguments: path and content");
        }
        const filePath = await resolveWorkspacePathStrict(cwd, rawPath);
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, content, "utf8");
        return {
          ok: true,
          outputText: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${filePath}`,
          detail: { type: "write", filePath, content },
        };
      }

      case "edit_file": {
        const rawPath = typeof args.path === "string" ? args.path : "";
        const oldString = typeof args.old_string === "string" ? args.old_string : undefined;
        const newString = typeof args.new_string === "string" ? args.new_string : undefined;
        const replaceAll = args.replace_all === true;
        if (!rawPath || oldString === undefined || newString === undefined) {
          throw new Error("Missing required arguments: path, old_string, and new_string");
        }
        if (oldString.length === 0) {
          throw new Error("old_string must not be empty");
        }
        const filePath = await resolveWorkspacePathStrict(cwd, rawPath);
        const original = await readFile(filePath, "utf8");
        const occurrences = original.split(oldString).length - 1;
        if (occurrences === 0) {
          throw new Error(`old_string not found in ${filePath}`);
        }
        if (occurrences > 1 && !replaceAll) {
          throw new Error(
            `old_string matched ${occurrences} times in ${filePath}. Provide more surrounding context or set replace_all: true.`,
          );
        }
        const updated = replaceAll
          ? original.split(oldString).join(newString)
          : original.replace(oldString, () => newString);
        await writeFile(filePath, updated, "utf8");
        return {
          ok: true,
          outputText: `Replaced ${replaceAll ? occurrences : 1} occurrence(s) in ${filePath}`,
          detail: { type: "edit", filePath, oldString, newString },
        };
      }

      case "run_command": {
        const command = typeof args.command === "string" ? args.command : "";
        if (!command.trim()) throw new Error("Missing required argument: command");
        const targetCwd = await resolveWorkspacePathStrict(
          cwd,
          typeof args.cwd === "string" ? args.cwd : undefined,
        );
        const rawTimeout =
          typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : 30_000;
        const timeoutMs = Math.min(120_000, Math.max(1_000, rawTimeout));

        const isWin = process.platform === "win32";
        const shellCmd = isWin ? "cmd.exe" : "/bin/bash";
        const shellArgs = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];

        const child = spawnProcess(shellCmd, shellArgs, {
          cwd: targetCwd,
          env: buildSanitizedCommandEnv(env),
          stdio: "pipe",
        });
        child.stdin?.end();

        let output = "";
        let outputTruncated = false;
        const append = (chunk: Buffer | string) => {
          if (output.length >= MAX_COMMAND_OUTPUT) {
            outputTruncated = true;
            return;
          }
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const remaining = MAX_COMMAND_OUTPUT - output.length;
          if (text.length > remaining) {
            output += text.slice(0, remaining);
            outputTruncated = true;
          } else {
            output += text;
          }
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);

        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          void terminateProcess(child);
        }, timeoutMs);

        const onAbort = () => {
          void terminateProcess(child);
        };
        signal.addEventListener("abort", onAbort, { once: true });

        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => resolve(code));
        }).finally(() => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        });

        const truncatedSuffix = outputTruncated ? "\n... [output truncated at 32KB]" : "";
        const bodyOut = `${output}${truncatedSuffix}`;
        const finalOutput = timedOut
          ? `${bodyOut}\n[Timed out after ${timeoutMs}ms]`.trim()
          : bodyOut || `(exited with code ${exitCode ?? "null"})`;
        const ok = !timedOut && !signal.aborted && exitCode === 0;

        return {
          ok,
          outputText: `Exit code: ${exitCode ?? "null"}\n${finalOutput}`,
          detail: {
            type: "shell",
            command,
            cwd: targetCwd,
            output: finalOutput,
            exitCode,
          },
          ...(ok
            ? {}
            : { errorMessage: timedOut ? `Timed out after ${timeoutMs}ms` : `Exited with code ${exitCode}` }),
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      outputText: `Error: ${message}`,
      detail: buildRunningToolDetail(name, args, cwd),
      errorMessage: message,
    };
  }
}
