import { App } from "obsidian";
import type {
  ChatSettings,
  UnifiedMessage,
  OpenAIConversationState,
  ContentBlock,
  AgentCallbacks,
  SelectionScope,
} from "../types";
import { sendMessage } from "../api/client";
import { clearOpenAIState } from "../api/openai";
import { TOOL_DEFINITIONS } from "../tools/registry";
import { executeTool } from "../tools/executor";
import { buildContext } from "./context";
import { buildSystemPrompt, buildContextMessage } from "./system-prompt";

const MAX_CONVERSATION_LENGTH = 50;
const KEEP_RECENT = 40;

// Debug logging: writes transcript to the vault's plugin config folder.
// Off in releases: it appends every prompt verbatim, never rotates, and the
// plugin folder syncs between devices. Flip locally when you need it.
const DEBUG = false;

function debugLog(app: App, label: string, data: unknown): void {
  if (!DEBUG) return;
  try {
    const timestamp = new Date().toISOString();
    const entry = `\n--- ${label} [${timestamp}] ---\n${JSON.stringify(data, null, 2)}\n`;
    // Use the adapter to write outside the vault
    app.vault.adapter.append(
      ".obsidian/plugins/obsidian-chat/debug.log",
      entry
    );
  } catch {
    // Debug logging should never break the app
  }
}

/** The user's own message, as opposed to a user message carrying tool results. */
function isTurnStart(message: UnifiedMessage): boolean {
  return message.role === "user" && typeof message.content === "string";
}

/**
 * The last `max` messages or so, starting on a user turn. A plain tail slice can
 * start on an assistant message, or on a tool_result whose tool_use was cut
 * off, and the API rejects both. So the cut moves forward to the next turn,
 * or, if no turn starts inside the window, back to the start of the one it's
 * in. With no `max`, this only drops a partial turn from the front.
 */
export function trimToTurns(messages: UnifiedMessage[], max = messages.length): UnifiedMessage[] {
  if (messages.length === 0) return messages;
  const cut = Math.max(0, messages.length - max);
  let start = cut;
  while (start < messages.length && !isTurnStart(messages[start])) start++;
  if (start === messages.length) {
    start = cut;
    while (start > 0 && !isTurnStart(messages[start])) start--;
    if (!isTurnStart(messages[start])) return [];
  }
  return start === 0 ? messages : messages.slice(start);
}

/**
 * The core agentic loop:
 * 1. Send user message + history to API
 * 2. If response contains tool_use, execute tools, append results, loop
 * 3. If response is end_turn, deliver text to user, done
 * 4. Safety: stop after maxIterations to prevent runaway loops
 */
export class AgentLoop {
  private messages: UnifiedMessage[] = [];
  private app: App;
  private settings: ChatSettings;
  /**
   * Bumped by abort(), clear() and every run(). A run only touches history or
   * fires callbacks while the generation it started with is still current, so
   * a stopped run that is still waiting on the network or a tool stays inert
   * even after the next run or a clear has begun. (A shared boolean couldn't do
   * that: the next run() or clear() reset it and revived the stopped run.)
   */
  private generation = 0;
  /**
   * OpenAI Responses API chaining state, owned per loop so that concurrent
   * sessions never chain onto each other's conversation. See
   * OpenAIConversationState.
   */
  private openaiState: OpenAIConversationState = { previousResponseId: null };

  constructor(app: App, settings: ChatSettings) {
    this.app = app;
    this.settings = settings;
  }

  /** Abort a running loop (e.g. user navigates away) */
  abort(): void {
    this.generation++;
  }

  /** Clear conversation history */
  clear(): void {
    this.generation++;
    this.messages = [];
    clearOpenAIState(this.openaiState);
  }

  /** Export API messages for persistence */
  exportMessages(): UnifiedMessage[] {
    return this.messages;
  }

  /** Restore API messages from persistence */
  importMessages(messages: UnifiedMessage[]): void {
    // Earlier versions saved with a plain tail slice, so a stored history can
    // start mid-turn. Repair that here rather than fail on the next send.
    this.messages = trimToTurns(messages);
  }

  /** Export the provider chaining state for persistence */
  exportOpenAIState(): OpenAIConversationState {
    return { ...this.openaiState };
  }

  /**
   * Restore provider chaining state. Persisting this matters: without it a
   * reloaded OpenAI session would start a fresh server-side chain while the
   * local transcript still showed the old turns.
   */
  importOpenAIState(state: OpenAIConversationState | undefined): void {
    this.openaiState = { previousResponseId: state?.previousResponseId ?? null };
  }

  /** Export the full conversation as a readable markdown transcript */
  exportTranscript(): string {
    const systemPrompt = buildSystemPrompt();

    const parts: string[] = [
      `# Obsidian Chat Transcript`,
      ``,
      `**Date:** ${new Date().toISOString()}`,
      `**Provider:** ${this.settings.provider}`,
      `**Model:** ${this.settings.model}`,
      ``,
      `## System Prompt`,
      ``,
      "```",
      systemPrompt,
      "```",
      ``,
      `## Conversation`,
      ``,
    ];

    for (const msg of this.messages) {
      if (typeof msg.content === "string") {
        parts.push(`### ${msg.role === "user" ? "User" : "Assistant"}`);
        parts.push(``);
        parts.push(msg.content);
        parts.push(``);
      } else {
        // Content blocks
        for (const block of msg.content) {
          if (block.type === "text" && block.text) {
            parts.push(`### Assistant`);
            parts.push(``);
            parts.push(block.text);
            parts.push(``);
          } else if (block.type === "tool_use") {
            parts.push(`### Tool Call: \`${block.name}\``);
            parts.push(``);
            parts.push("```json");
            parts.push(JSON.stringify(block.input, null, 2));
            parts.push("```");
            parts.push(``);
          } else if (block.type === "tool_result") {
            parts.push(`### Tool Result ${block.is_error ? "(ERROR)" : ""}`);
            parts.push(``);
            parts.push("```");
            parts.push(block.content || "(empty)");
            parts.push("```");
            parts.push(``);
          }
        }
      }
    }

    return parts.join("\n");
  }

  /** Run one user turn through the agentic loop */
  async run(
    userMessage: string,
    callbacks: AgentCallbacks,
    selection?: SelectionScope | null
  ): Promise<void> {
    const generation = ++this.generation;
    const stopped = () => generation !== this.generation;

    // Build context once per user turn and prepend to the user message
    const context = buildContext(this.app);
    const contextPrefix = buildContextMessage(context);

    // If there's a selection, inject it as scoped context
    let fullMessage: string;
    if (selection) {
      fullMessage = [
        contextPrefix,
        "",
        `[Selection scope: The user has selected text in ${selection.filePath}. Work only within this selection. When using edit_document, use find_replace with text from within this selection. Do not modify text outside the selection.]`,
        "",
        `Selected text:`,
        selection.text.split("\n").map((line) => `> ${line}`).join("\n"),
        "",
        userMessage,
      ].join("\n");
    } else {
      fullMessage = `${contextPrefix}\n\n${userMessage}`;
    }

    this.messages.push({ role: "user", content: fullMessage });

    // Prune if conversation is too long
    this.pruneHistory();

    // System prompt is static (cache-friendly). Built once, identical every call.
    const systemPrompt = buildSystemPrompt();

    debugLog(this.app, "USER_MESSAGE", { userMessage, hasSelection: !!selection });

    const maxIterations = this.settings.maxIterations || 20;

    for (let i = 0; i < maxIterations; i++) {
      if (stopped()) return;

      callbacks.onThinking();

      // Invalidate the live chain before dispatch, including failed or stopped turns.
      if (this.settings.provider === "anthropic" || this.settings.provider === "custom") {
        clearOpenAIState(this.openaiState);
      }
      const requestState = { ...this.openaiState };
      let response;
      try {
        response = await sendMessage(
          this.settings,
          this.messages,
          TOOL_DEFINITIONS,
          systemPrompt,
          requestState
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        debugLog(this.app, "API_ERROR", { error: msg, model: this.settings.model, provider: this.settings.provider });
        // A stopped run's request can still fail later; its error belongs to
        // no one now, so don't show it in the current turn.
        if (stopped()) return;
        callbacks.onError(msg);
        return;
      }

      debugLog(this.app, "API_RESPONSE", { stopReason: response.stopReason, contentTypes: response.content.map(b => b.type), usage: response.usage });

      if (stopped()) return;

      this.openaiState = requestState;

      // Process response content blocks
      const toolCalls: ContentBlock[] = [];
      const textParts: string[] = [];

      for (const block of response.content) {
        if (block.type === "text" && block.text) {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push(block);
        }
      }

      // Emit any text before tool calls (skip if ask_user is coming to avoid
      // rendering the question twice: once as text and once via showAskUser)
      const hasAskUser = toolCalls.some((tc) => tc.name === "ask_user");
      if (textParts.length > 0 && toolCalls.length > 0 && !hasAskUser) {
        callbacks.onResponse(textParts.join(""));
      }

      // Append assistant message to history
      this.messages.push({ role: "assistant", content: response.content });

      // If no tool calls, we're done
      if (toolCalls.length === 0) {
        if (textParts.length > 0) {
          callbacks.onResponse(textParts.join(""));
        }
        return;
      }

      // Execute tool calls and collect results
      const resultBlocks: ContentBlock[] = [];

      for (const tc of toolCalls) {
        if (stopped()) return;

        callbacks.onToolCall(tc.name!, tc.input!);

        const result = await executeTool(
          this.app,
          tc.name!,
          tc.input!,
          callbacks.onAskUser
        );
        if (stopped()) return;

        callbacks.onToolResult(tc.name!, result);

        resultBlocks.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: result.result,
          is_error: result.isError,
        });
      }

      // Append tool results as user message
      this.messages.push({ role: "user", content: resultBlocks });
    }

    // If we get here, we hit the iteration limit
    callbacks.onError(
      `Reached maximum iterations (${maxIterations}). The task may be too complex for a single conversation turn.`
    );
  }

  /** Drop oldest messages when conversation gets too long, keeping recent context */
  private pruneHistory(): void {
    if (this.messages.length > MAX_CONVERSATION_LENGTH) {
      this.messages = trimToTurns(this.messages, KEEP_RECENT);
    }
  }
}
