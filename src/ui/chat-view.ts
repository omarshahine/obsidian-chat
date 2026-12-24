import { ItemView, WorkspaceLeaf, Notice } from "obsidian";
import { mount, unmount } from "svelte";
import type ChatPlugin from "../main";
import ChatContainer from "./ChatContainer.svelte";
import type { ToolResult, SelectionScope } from "../types";
import { getModelDisplayName } from "../settings";

export const VIEW_TYPE_CHAT = "ochat-view";

/**
 * Chat view for Obsidian Chat.
 * Desktop: right sidebar. Mobile: right sidebar (slides in from edge).
 * Uses the plugin's shared AgentLoop and chatHistory so conversations
 * survive the view being closed and reopened (e.g. sidebar toggle).
 */
export class ObsidianChatView extends ItemView {
  private plugin: ChatPlugin;
  private chatContainer: ReturnType<typeof ChatContainer> | undefined;
  private running = false;
  /**
   * Bumped by each turn, Stop and Clear. A stopped turn's promise still settles
   * later; only the current turn may unlock input when it does.
   */
  private turn = 0;

  constructor(leaf: WorkspaceLeaf, plugin: ChatPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_CHAT;
  }

  getDisplayText(): string {
    return "Chat";
  }

  getIcon(): string {
    return "message-circle";
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("ochat-view-container");

    this.chatContainer = mount(ChatContainer, {
      target: container,
      props: {
        app: this.app,
        component: this,
        provider: this.plugin.settings.provider,
        model: getModelDisplayName(this.plugin.settings.provider, this.plugin.settings.model),
        onSend: (text: string, selection: SelectionScope | null) =>
          this.handleUserMessage(text, selection),
        onClear: () => this.handleClear(),
        onStop: () => this.handleStop(),
        onNewSession: () => this.plugin.newChat(),
        onSelectSession: (id: string) => this.switchSession(id),
      },
    });

    this.renderActiveSession();
  }

  /**
   * Paint the active session's transcript and refresh the switcher. Called on
   * open and on every session change, so the view always reflects exactly one
   * session's history.
   */
  renderActiveSession(): void {
    const chat = this.chatContainer;
    if (!chat) return;

    const active = this.plugin.sessions.active();
    chat.setSessions(
      this.plugin.sessions.list().map((s) => ({ id: s.id, title: s.title })),
      active.id
    );

    chat.clearMessages();
    for (const msg of active.chatHistory) {
      switch (msg.type) {
        case "user":
          chat.addUserMessage(msg.text!, msg.selection);
          break;
        case "assistant":
          chat.addAssistantMessage(msg.text!);
          break;
        case "tool-result":
          if (msg.toolName && msg.toolResult) {
            const id = chat.addToolCall(msg.toolName, msg.toolInput || {});
            chat.updateToolResult(id, msg.toolName, msg.toolResult);
          }
          break;
        case "error":
          chat.addError(msg.text!);
          break;
      }
    }

    chat.setInputEnabled(true);
    chat.focus();
  }

  /**
   * Switch which session the view shows. Refuses mid-turn so a running
   * agent's callbacks cannot write into the wrong transcript.
   */
  private switchSession(id: string): boolean {
    if (!this.canSwitchSession() || !this.plugin.sessions.setActive(id)) return false;
    this.renderActiveSession();
    void this.plugin.saveChatHistory();
    return true;
  }

  /** Keep a pending question or response attached to its original session. */
  canSwitchSession(): boolean {
    if (!this.running) return true;
    new Notice("Please wait for the current response to complete.");
    return false;
  }

  async onClose(): Promise<void> {
    this.plugin.sessions.active().agent.abort();
    this.turn++;
    this.running = false;
    if (this.chatContainer) {
      this.chatContainer.cancelAskUser();
      unmount(this.chatContainer);
      this.chatContainer = undefined;
    }
  }

  /** Export the full transcript for debugging */
  getTranscript(): string {
    return this.plugin.sessions.active().agent.exportTranscript();
  }

  /** Programmatically send a message */
  sendMessage(text: string): void {
    this.handleUserMessage(text, this.chatContainer?.getSelection() ?? null);
  }

  /** Set the selection scope and show the pill */
  setSelection(selection: SelectionScope): void {
    this.chatContainer?.setSelection(selection);
  }

  /** Focus the input */
  focus(): void {
    this.chatContainer?.focus();
  }

  /** Update the model display name in the header */
  updateModel(name: string): void {
    this.chatContainer?.setModel(name);
  }

  /** Clear conversation */
  clearConversation(): void {
    this.handleClear();
  }

  private async handleUserMessage(
    text: string,
    selection: SelectionScope | null
  ): Promise<void> {
    if (this.running) {
      new Notice("Please wait for the current response to complete.");
      return;
    }

    const chat = this.chatContainer!;
    // Pin the session for the whole turn. The user can't switch mid-turn, but
    // resolving it once keeps every callback below writing to one transcript.
    const session = this.plugin.sessions.active();
    const history = session.chatHistory;

    this.running = true;
    const turn = ++this.turn;
    chat.addUserMessage(text, selection ?? undefined);
    history.push(selection ? { type: "user", text, selection } : { type: "user", text });
    session.maybeTitleFrom(text);
    session.touch();
    chat.setSessions(
      this.plugin.sessions.list().map((s) => ({ id: s.id, title: s.title })),
      session.id
    );
    chat.setInputEnabled(false);

    const toolCallIds = new Map<string, number>();

    try {
      await session.agent.run(text, {
        onThinking: () => {
          chat.showThinking();
        },
        onToolCall: (name, input) => {
          chat.hideThinking();
          if (name === "ask_user") return;
          const msgId = chat.addToolCall(name, input);
          toolCallIds.set(`latest-${name}`, msgId);
        },
        onToolResult: (name, result: ToolResult) => {
          if (name === "ask_user") return;
          const msgId = toolCallIds.get(`latest-${name}`);
          if (msgId !== undefined) {
            chat.updateToolResult(msgId, name, result);
          }
          history.push({ type: "tool-result", toolName: name, toolInput: {}, toolResult: result });
        },
        onResponse: (text) => {
          chat.hideThinking();
          chat.addAssistantMessage(text);
          history.push({ type: "assistant", text });
        },
        onAskUser: async (question, options) => {
          chat.hideThinking();
          chat.setInputEnabled(true);
          const answer = await chat.showAskUser(question, options);
          if (turn === this.turn) chat.setInputEnabled(false);
          return answer;
        },
        onError: (error) => {
          chat.hideThinking();
          chat.addError(error);
          history.push({ type: "error", text: error });
        },
      }, selection);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      chat.addError(`Unexpected error: ${msg}`);
      history.push({ type: "error", text: `Unexpected error: ${msg}` });
    } finally {
      session.touch();
      if (turn === this.turn) {
        this.running = false;
        chat.setInputEnabled(true);
      }
      // Persist after each turn
      this.plugin.saveChatHistory();
    }
  }

  private handleStop(): void {
    this.plugin.sessions.active().agent.abort();
    this.turn++;
    this.running = false;
    const chat = this.chatContainer;
    if (chat) {
      chat.cancelAskUser();
      chat.hideThinking();
      chat.setInputEnabled(true);
      chat.focus();
    }
    this.plugin.saveChatHistory();
  }

  private handleClear(): void {
    const session = this.plugin.sessions.active();
    session.agent.abort();
    this.chatContainer?.cancelAskUser();
    session.agent.clear();
    session.chatHistory = [];
    session.touch();
    this.chatContainer?.clearMessages();
    this.turn++;
    this.running = false;
    this.chatContainer?.setInputEnabled(true);
    // Clear persisted state
    this.plugin.saveChatHistory();
  }
}
