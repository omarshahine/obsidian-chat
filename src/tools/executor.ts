import { App, TFile, normalizePath } from "obsidian";
import type { AgentCallbacks, ToolResult } from "../types";
import { TOOL_DEFINITIONS } from "./registry";

type AskUserCallback = AgentCallbacks["onAskUser"];

/** Each tool's `required` params, read once from its schema. */
const REQUIRED_PARAMS = new Map(
  TOOL_DEFINITIONS.map((t) => [t.name, (t.inputSchema.required as string[] | undefined) ?? []])
);

/**
 * The required params a call left out. Absent means undefined or null, not
 * falsy: `content: ""` is a legitimate way to delete text with edit_document and
 * a valid body for create_file. Checks that need more than presence (a non-empty
 * path, properties being an object) and params required by only one operation
 * (`find`, `position`) stay in the tools themselves.
 */
function missingRequiredParams(toolName: string, input: Record<string, unknown>): string[] {
  const required = REQUIRED_PARAMS.get(toolName) ?? [];
  return required.filter((name) => input[name] === undefined || input[name] === null);
}

/**
 * Executes a tool call against the Obsidian Vault API.
 * Uses docs-recommended patterns:
 * - getFileByPath() for direct file lookups
 * - cachedRead() for display-only reads
 * - vault.process() for atomic edits
 * - fileManager.renameFile() for link-aware renames
 * - vault.trash() for safe deletes
 */
export async function executeTool(
  app: App,
  toolName: string,
  input: Record<string, unknown>,
  onAskUser: AskUserCallback
): Promise<ToolResult> {
  try {
    const missing = missingRequiredParams(toolName, input);
    if (missing.length > 0) {
      const names = missing.map((n) => `'${n}'`).join(", ");
      const verb = missing.length === 1 ? "parameter is" : "parameters are";
      return { result: `${names} ${verb} required.`, isError: true };
    }

    switch (toolName) {
      case "read_document":
        return await readDocument(app, input);
      case "edit_document":
        return await editDocument(app, input);
      case "search_vault":
        return await searchVault(app, input);
      case "read_file":
        return await readFile(app, input);
      case "create_file":
        return await createFile(app, input);
      case "list_files":
        return await listFiles(app, input);
      case "rename_file":
        return await renameFile(app, input);
      case "delete_file":
        return await deleteFile(app, input);
      case "get_properties":
        return await getProperties(app, input);
      case "set_properties":
        return await setProperties(app, input);
      case "get_backlinks":
        return await getBacklinks(app, input);
      case "get_current_datetime":
        return getCurrentDatetime();
      case "open_document":
        return await openDocument(app, input);
      case "ask_user":
        return await askUser(input, onAskUser);
      default:
        return { result: `Unknown tool: ${toolName}`, isError: true };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { result: `Tool error: ${msg}`, isError: true };
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Resolve a file from path or active file */
function resolveFile(app: App, path?: string): TFile | null {
  if (path) {
    return app.vault.getFileByPath(normalizePath(path));
  }
  return app.workspace.getActiveFile();
}

/** Ensure parent folders exist for a path */
async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const parentPath = filePath.substring(0, filePath.lastIndexOf("/"));
  if (parentPath && !app.vault.getFolderByPath(parentPath)) {
    await app.vault.createFolder(parentPath);
  }
}

function findFrontmatterEnd(content: string): number {
  const opening = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(content);
  if (!opening) return -1;
  const closing = /^---[ \t]*(?=\r?$)/gm;
  closing.lastIndex = opening[0].length;
  const match = closing.exec(content);
  return match ? match.index + match[0].length : -1;
}

// ─── Tool Implementations ───────────────────────────────────────────────────

async function readDocument(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const file = resolveFile(app, input.path as string | undefined);
  if (!file) {
    return { result: input.path ? `File not found: ${input.path}` : "No active document open.", isError: true };
  }

  // cachedRead() is faster for display-only reads
  const content = await app.vault.cachedRead(file);
  return { result: `# ${file.path}\n\n${content}`, isError: false, path: file.path };
}

async function editDocument(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const operation = input.operation as string;
  const content = input.content as string;
  const find = input.find as string | undefined;
  const position = input.position as string | undefined;

  const file = resolveFile(app, input.path as string | undefined);
  if (!file) {
    return { result: input.path ? `File not found: ${input.path}` : "No active document open.", isError: true };
  }

  switch (operation) {
    case "replace_all":
      await app.vault.modify(file, content);
      return { result: `Replaced all content in ${file.path}.`, isError: false, path: file.path };

    case "find_replace": {
      if (!find) {
        return { result: "'find' parameter is required for find_replace.", isError: true };
      }

      // Use vault.process() for atomic read-modify-write
      let resultMsg = "";
      let found = false;

      await app.vault.process(file, (data) => {
        const idx = data.indexOf(find);
        if (idx === -1) {
          found = false;
          return data; // Return unchanged
        }
        found = true;
        const secondIdx = data.indexOf(find, idx + 1);
        if (secondIdx !== -1) {
          resultMsg = "[Note: Multiple matches found, replacing first occurrence.]\n";
        }
        return data.substring(0, idx) + content + data.substring(idx + find.length);
      });

      if (!found) {
        return {
          result: "Could not find the specified text. Make sure it matches exactly (including whitespace and line breaks).",
          isError: true,
        };
      }

      return {
        result: `${resultMsg}Successfully replaced text in ${file.path}.`,
        isError: false,
        path: file.path,
        // Diff is just the changed snippets — never the whole file.
        diff: { path: file.path, before: find, after: content },
      };
    }

    case "insert": {
      if (!position) {
        return { result: "'position' parameter is required for insert.", isError: true };
      }

      await app.vault.process(file, (data) => {
        switch (position) {
          case "beginning":
            return content + "\n" + data;
          case "end":
            return data + "\n" + content;
          case "after_frontmatter": {
            const fmEnd = findFrontmatterEnd(data);
            if (fmEnd === -1) return content + "\n" + data;
            const newline = data.includes("\r\n") ? "\r\n" : "\n";
            return data.substring(0, fmEnd) + newline + content + data.substring(fmEnd);
          }
          default:
            return data; // Unknown position, return unchanged
        }
      });

      if (position !== "beginning" && position !== "end" && position !== "after_frontmatter") {
        return { result: `Unknown position: ${position}`, isError: true };
      }

      return { result: `Inserted content at ${position} of ${file.path}.`, isError: false, path: file.path };
    }

    default:
      return { result: `Unknown operation: ${operation}`, isError: true };
  }
}

async function searchVault(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const query = (input.query as string).toLowerCase();
  const searchContent = input.searchContent as boolean | undefined;
  const requestedLimit = typeof input.limit === "number" && Number.isFinite(input.limit)
    ? input.limit : 10;
  const limit = Math.max(1, Math.min(Math.floor(requestedLimit), 50));

  const files = app.vault.getFiles();
  const notes: string[] = [];
  const attachments: string[] = [];
  let unreadableNotes = 0;

  for (const file of files) {
    if (notes.length >= limit) break;
    const results = file.extension === "md" ? notes : attachments;
    if (results.length >= limit) continue;

    if (file.path.toLowerCase().includes(query)) {
      results.push(`- ${file.path}`);
      continue;
    }

    if (searchContent && file.extension === "md") {
      // cachedRead() avoids redundant disk reads
      let content: string;
      try {
        content = await app.vault.cachedRead(file);
      } catch {
        unreadableNotes++;
        continue;
      }
      const lowerContent = content.toLowerCase();
      const idx = lowerContent.indexOf(query);
      if (idx !== -1) {
        const start = Math.max(0, idx - 50);
        const end = Math.min(content.length, idx + query.length + 50);
        const snippet = content.substring(start, end).replace(/\n/g, " ");
        results.push(`- ${file.path}: ...${snippet}...`);
      }
    }
  }

  const results = [...notes, ...attachments.slice(0, limit - notes.length)];
  const incompleteNote = unreadableNotes > 0
    ? `\nSearch incomplete: could not read ${unreadableNotes} Markdown file(s).`
    : "";
  if (results.length === 0) {
    return { result: `No results found for "${input.query}".${incompleteNote}`, isError: false };
  }

  return {
    result: `Found ${results.length} result(s):\n${results.join("\n")}${incompleteNote}`,
    isError: false,
  };
}

async function readFile(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = input.path as string;
  if (!path) {
    return { result: "'path' parameter is required.", isError: true };
  }

  const file = app.vault.getFileByPath(normalizePath(path));
  if (!file) {
    return { result: `File not found: ${path}`, isError: true };
  }

  const content = await app.vault.cachedRead(file);
  return { result: content, isError: false, path: file.path };
}

async function createFile(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = normalizePath(input.path as string);
  const content = input.content as string;

  if (!path) {
    return { result: "'path' parameter is required.", isError: true };
  }

  if (app.vault.getFileByPath(path)) {
    return { result: `File already exists: ${path}. Use edit_document to modify it.`, isError: true };
  }

  await ensureParentFolder(app, path);
  await app.vault.create(path, content || "");
  return { result: `Created ${path}.`, isError: false, path };
}

async function listFiles(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const folder = input.folder as string | undefined;
  const extension = input.extension as string | undefined;

  let files = app.vault.getFiles();

  if (folder) {
    const normalizedFolder = normalizePath(folder);
    files = files.filter((f) =>
      f.path.startsWith(normalizedFolder + "/") || f.path === normalizedFolder
    );
  }

  if (extension) {
    const ext = extension.startsWith(".") ? extension : `.${extension}`;
    files = files.filter((f) => f.path.endsWith(ext));
  }

  const paths = files.map((f) => f.path).sort();
  const capped = paths.slice(0, 100);
  const suffix = paths.length > 100 ? `\n\n(Showing 100 of ${paths.length} files)` : "";

  if (capped.length === 0) {
    return { result: "No files found matching the criteria.", isError: false };
  }

  return {
    result: capped.map((p) => `- ${p}`).join("\n") + suffix,
    isError: false,
  };
}

async function renameFile(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = input.path as string;
  const newPath = input.new_path as string;

  if (!path || !newPath) {
    return { result: "Both 'path' and 'new_path' parameters are required.", isError: true };
  }

  const file = app.vault.getAbstractFileByPath(normalizePath(path));
  if (!file) {
    return { result: `File not found: ${path}`, isError: true };
  }

  const normalizedNew = normalizePath(newPath);

  if (app.vault.getAbstractFileByPath(normalizedNew)) {
    return { result: `A file already exists at: ${normalizedNew}`, isError: true };
  }

  await ensureParentFolder(app, normalizedNew);

  // fileManager.renameFile() updates all internal links automatically
  await app.fileManager.renameFile(file, normalizedNew);
  return {
    result: `Renamed ${path} to ${normalizedNew}.`,
    isError: false,
    // A renamed folder has no note to open, so only a file gets a link.
    path: file instanceof TFile ? normalizedNew : undefined,
  };
}

async function deleteFile(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = input.path as string;
  if (!path) {
    return { result: "'path' parameter is required.", isError: true };
  }

  const file = app.vault.getAbstractFileByPath(normalizePath(path));
  if (!file) {
    return { result: `File not found: ${path}`, isError: true };
  }

  // vault.trash() respects user's trash setting (.trash or system trash)
  await app.vault.trash(file, true);
  return { result: `Moved ${path} to trash.`, isError: false };
}

async function getProperties(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const file = resolveFile(app, input.path as string | undefined);
  if (!file) {
    return { result: input.path ? `File not found: ${input.path}` : "No active document open.", isError: true };
  }

  const cache = app.metadataCache.getFileCache(file);
  const frontmatter = cache?.frontmatter;

  if (!frontmatter) {
    return { result: `No frontmatter properties found in ${file.path}.`, isError: false, path: file.path };
  }

  // Remove the position metadata that Obsidian adds internally
  const clean = { ...frontmatter };
  delete clean.position;

  return { result: JSON.stringify(clean, null, 2), isError: false, path: file.path };
}

async function setProperties(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const props = input.properties as Record<string, unknown>;
  if (!props || typeof props !== "object") {
    return { result: "'properties' parameter must be an object.", isError: true };
  }

  const file = resolveFile(app, input.path as string | undefined);
  if (!file) {
    return { result: input.path ? `File not found: ${input.path}` : "No active document open.", isError: true };
  }

  // Use Obsidian's built-in processFrontMatter for safe YAML handling
  await app.fileManager.processFrontMatter(file, (frontmatter) => {
    for (const [key, value] of Object.entries(props)) {
      if (value === null) {
        delete frontmatter[key];
      } else {
        frontmatter[key] = value;
      }
    }
  });

  const setKeys = Object.entries(props).filter(([, v]) => v !== null).map(([k]) => k);
  const removedKeys = Object.entries(props).filter(([, v]) => v === null).map(([k]) => k);
  const parts: string[] = [];
  if (setKeys.length > 0) parts.push(`Set: ${setKeys.join(", ")}`);
  if (removedKeys.length > 0) parts.push(`Removed: ${removedKeys.join(", ")}`);

  return { result: `Updated properties in ${file.path}. ${parts.join(". ")}.`, isError: false, path: file.path };
}

async function getBacklinks(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const file = resolveFile(app, input.path as string | undefined);
  if (!file) {
    return { result: input.path ? `File not found: ${input.path}` : "No active document open.", isError: true };
  }

  // resolvedLinks maps: source path -> { target path -> link count }
  const allLinks = app.metadataCache.resolvedLinks;
  const backlinks: string[] = [];

  for (const [sourcePath, targets] of Object.entries(allLinks)) {
    if (targets[file.path]) {
      backlinks.push(sourcePath);
    }
  }

  if (backlinks.length === 0) {
    return { result: `No backlinks found for ${file.path}.`, isError: false, path: file.path };
  }

  backlinks.sort();
  return {
    result: `${backlinks.length} note(s) link to ${file.path}:\n${backlinks.map((p) => `- ${p}`).join("\n")}`,
    isError: false,
    path: file.path,
  };
}

function getCurrentDatetime(): ToolResult {
  const now = new Date();
  const iso = now.toISOString();
  const local = now.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
  const dateOnly = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; // YYYY-MM-DD for daily notes

  return {
    result: `Local: ${local}\nISO: ${iso}\nDate: ${dateOnly}`,
    isError: false,
  };
}

async function openDocument(
  app: App,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = input.path as string;
  if (!path) {
    return { result: "'path' parameter is required.", isError: true };
  }

  const file = app.vault.getFileByPath(normalizePath(path));
  if (!file) {
    return { result: `File not found: ${path}`, isError: true };
  }

  // Open in the most recent non-chat leaf so it doesn't replace the sidebar
  const leaf = app.workspace.getLeaf(false);
  await leaf.openFile(file);
  return { result: `Opened ${file.path}.`, isError: false, path: file.path };
}

async function askUser(
  input: Record<string, unknown>,
  onAskUser: AskUserCallback
): Promise<ToolResult> {
  const question = input.question;
  if (typeof question !== "string" || !question.trim()) {
    return { result: "'question' must be a non-empty string.", isError: true };
  }

  // Provider JSON schemas guide the model but are not a runtime guarantee.
  // Reject malformed or duplicate options before pausing the conversation.
  let options: string[] | undefined;
  if (input.options !== undefined) {
    if (!Array.isArray(input.options) || input.options.length < 2 ||
        input.options.length > 6 || input.options.some(
          (option) => typeof option !== "string" || !option.trim() || option.trim().length > 120
        )) {
      return { result: "'options' must contain 2–6 non-empty strings of at most 120 characters.", isError: true };
    }
    options = input.options.map((option: string) => option.trim());
    if (new Set(options).size !== options.length) {
      return { result: "'options' must be distinct.", isError: true };
    }
  }

  const answer = await onAskUser(question, options);
  return { result: answer, isError: false };
}
