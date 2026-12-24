<script lang="ts">
  import type { App, Component as ObsidianComponent } from "obsidian";
  import { Keymap, MarkdownRenderer, Notice } from "obsidian";
  import type { ToolResult, SelectionScope } from "../types";
  import { lineDiff } from "../util/diff";

  interface ChatMessage {
    id: number;
    type: "user" | "assistant" | "tool-call" | "tool-result" | "error" | "thinking";
    text?: string;
    toolName?: string;
    toolInput?: Record<string, unknown>;
    toolResult?: ToolResult;
    /** On a user message: the editor selection that was sent with it. */
    selection?: SelectionScope;
  }

  interface Props {
    app: App;
    component: ObsidianComponent;
    provider: string;
    model: string;
    onSend: (text: string, selection: SelectionScope | null) => void;
    onClear: () => void;
    onStop: () => void;
    onNewSession: () => void;
    onSelectSession: (id: string) => boolean;
  }

  let {
    app,
    component,
    provider,
    model,
    onSend,
    onClear,
    onStop,
    onNewSession,
    onSelectSession,
  }: Props = $props();

  let displayModel = $state("");
  // Session switcher state, pushed in from chat-view.ts via setSessions().
  let sessions = $state<Array<{ id: string; title: string }>>([]);
  let activeSessionId = $state("");
  let messages = $state<ChatMessage[]>([]);
  let inputText = $state("");
  let inputEnabled = $state(true);
  let placeholder = $state("Ask anything...");
  let messagesEl: HTMLElement | undefined = $state();
  let textareaEl: HTMLTextAreaElement | undefined = $state();
  let nextId = 0;

  // Selection scope (shown as a pill above input)
  let selection = $state<SelectionScope | null>(null);

  // ask_user support
  let askUserResolve: ((value: string) => void) | null = $state(null);
  let askUserOptions = $state<Array<{ questionId: number; text: string }>>([]);
  let askUserQuestionId = 0;

  // Sync model prop to local state (also updateable via setModel)
  $effect(() => {
    displayModel = model;
  });

  // Auto-scroll when messages change
  $effect(() => {
    // Track messages array length to trigger scroll
    messages.length;
    if (messagesEl) {
      requestAnimationFrame(() => {
        messagesEl!.scrollTop = messagesEl!.scrollHeight;
      });
    }
  });

  // ─── Public API (called from chat-view.ts / chat-modal.ts) ────────────

  export function addUserMessage(text: string, selection?: SelectionScope): void {
    messages.push({ id: nextId++, type: "user", text, selection });
  }

  export function addAssistantMessage(text: string): void {
    messages.push({ id: nextId++, type: "assistant", text });
  }

  export function addToolCall(name: string, input: Record<string, unknown>): number {
    const id = nextId++;
    messages.push({ id, type: "tool-call", toolName: name, toolInput: input });
    return id;
  }

  export function updateToolResult(msgId: number, name: string, result: ToolResult): void {
    const msg = messages.find((m) => m.id === msgId);
    if (msg) {
      msg.type = "tool-result";
      msg.toolName = name;
      msg.toolResult = result;
    }
  }

  export function showThinking(): void {
    // Only add if not already showing
    if (!messages.some((m) => m.type === "thinking")) {
      messages.push({ id: nextId++, type: "thinking" });
    }
  }

  export function hideThinking(): void {
    const idx = messages.findIndex((m) => m.type === "thinking");
    if (idx !== -1) messages.splice(idx, 1);
  }

  export function addError(text: string): void {
    messages.push({ id: nextId++, type: "error", text });
  }

  export function showAskUser(question: string, options: readonly string[] = []): Promise<string> {
    addAssistantMessage(question);
    placeholder = "Type your answer...";
    inputEnabled = true;
    const questionId = ++askUserQuestionId;
    askUserOptions = options.map((text) => ({ questionId, text }));

    return new Promise<string>((resolve) => {
      askUserResolve = resolve;
      textareaEl?.focus();
    });
  }

  /** Release a paused agent when its turn is aborted, without sending an answer. */
  export function cancelAskUser(): void {
    const resolve = askUserResolve;
    askUserResolve = null;
    askUserOptions = [];
    resolve?.("");
  }

  export function setInputEnabled(enabled: boolean): void {
    inputEnabled = enabled;
    placeholder = enabled ? "Ask anything..." : "Reply in progress...";
  }

  export function clearMessages(): void {
    messages = [];
    selection = null;
    hideThinking();
  }

  export function focus(): void {
    textareaEl?.focus();
  }

  /** Update the model display name in the header */
  /** Replace the session list shown in the switcher. */
  export function setSessions(
    list: Array<{ id: string; title: string }>,
    activeId: string
  ): void {
    sessions = list;
    activeSessionId = activeId;
  }

  function handleSessionChange(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    const id = select.value;
    if (id && id !== activeSessionId && !onSelectSession(id)) {
      select.value = activeSessionId;
    }
  }

  export function setModel(name: string): void {
    displayModel = name;
  }

  /** Set the selection scope (shows pill in UI) */
  export function setSelection(sel: SelectionScope): void {
    selection = sel;
  }

  /** Get the current selection scope */
  export function getSelection(): SelectionScope | null {
    return selection;
  }

  /** Clear the selection scope */
  export function clearSelection(): void {
    selection = null;
  }

  // ─── Internal handlers ────────────────────────────────────────────────

  function handleSend(): void {
    // The textarea stays enabled during a turn (disabling it would blur it and
    // drop the mobile keyboard), so sending is blocked here instead.
    if (!inputEnabled) return;
    const text = inputText.trim();
    if (!text) return;

    inputText = "";
    resetHeight();
    // Restore keyboard-button focus on this explicit send, before the reply runs.
    textareaEl?.focus();

    if (answerAskUser(text)) return;

    // Pass current selection and consume it (one-shot per send)
    const currentSelection = selection;
    selection = null;
    onSend(text, currentSelection);
  }

  /** Consume exactly one answer before the awaiting callback resumes. */
  function answerAskUser(text: string): boolean {
    const resolve = askUserResolve;
    if (!resolve || !inputEnabled) return false;
    askUserResolve = null;
    askUserOptions = [];
    // The promise continuation will resume the agent; lock immediately so a
    // double tap or Enter cannot start a second user turn during that gap.
    setInputEnabled(false);
    addUserMessage(text);
    resolve(text);
    return true;
  }

  function handleAskUserOption(choice: { questionId: number; text: string }): void {
    if (!askUserResolve || !inputEnabled || choice.questionId !== askUserQuestionId ||
        !askUserOptions.some((option) => option.text === choice.text)) return;
    // A choice is an explicit answer. Do not discard separately typed draft
    // text or consume the note selection that belongs to the next user turn.
    textareaEl?.focus();
    answerAskUser(choice.text);
  }

  function handleKeydown(e: KeyboardEvent): void {
    // Enter confirms an IME candidate (CJK input); it must not send. keyCode
    // 229 covers browsers that fire keydown after compositionend.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  /**
   * Tapping send/stop shouldn't pull focus (and the mobile keyboard) off the
   * textarea. Focus moves as the default action of mousedown (touch taps fire
   * a compat one), so that is what has to be cancelled, not pointerdown.
   */
  function keepFocus(e: MouseEvent): void {
    e.preventDefault();
  }

  function autoGrow(): void {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = Math.min(textareaEl.scrollHeight, 300) + "px";
  }

  function resetHeight(): void {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
  }

  // Render markdown into a DOM node using Obsidian's renderer
  function renderMarkdown(node: HTMLElement, text: string): void {
    node.empty();
    MarkdownRenderer.render(app, text, node, "", component);
  }

  // Use action for markdown rendering
  function markdown(node: HTMLElement, text: string) {
    renderMarkdown(node, text);
    // Obsidian only resolves internal links for panes that are backed by a
    // file; a chat pane is not one, so rendered [[wikilinks]] and relative
    // markdown links sit there inert unless we navigate them ourselves.
    node.addEventListener("click", handleLinkClick);
    node.addEventListener("auxclick", handleLinkClick);
    return {
      update(newText: string) {
        renderMarkdown(node, newText);
      },
      destroy() {
        node.removeEventListener("click", handleLinkClick);
        node.removeEventListener("auxclick", handleLinkClick);
      },
    };
  }

  /**
   * Which pane a click asks for: mod-click a new tab or split, middle-click a
   * new tab, plain click the last-used main-area pane. Same rules as
   * Obsidian's own links, so the chat does not feel like an exception.
   */
  function panePreference(event: MouseEvent): ReturnType<typeof Keymap.isModEvent> {
    return event.button === 1 ? "tab" : Keymap.isModEvent(event);
  }

  /**
   * Open an internal link clicked inside a rendered message.
   *
   * External links are left alone — the browser and Obsidian already handle
   * those. Links are resolved against the note you are currently looking at,
   * which is what makes a bare `[[Note]]` behave the way it would in that
   * note, and are checked before opening so a link to something that is not
   * in the vault says so instead of creating an empty note.
   */
  function handleLinkClick(event: MouseEvent): void {
    // auxclick covers every non-primary button; only middle-click navigates.
    if (event.type === "auxclick" && event.button !== 1) return;

    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;

    // data-href is what Obsidian puts the link target in; requiring it (or the
    // internal-link class) keeps footnote and tag anchors out of here.
    const raw = anchor.getAttribute("data-href");
    const href = raw ?? (anchor.classList.contains("internal-link") ? anchor.getAttribute("href") : null);
    if (!href) return;

    // Stop here rather than let the click bubble on to anything else.
    event.preventDefault();
    event.stopPropagation();

    const sourcePath = app.workspace.getActiveFile()?.path ?? "";
    // Obsidian decodes Markdown links during rendering; wikilinks stay
    // literal. Decoding again could silently open a different note.
    const target = href.split("#")[0];
    // An empty target resolves to the source note, or null when there is no
    // active note. Validate it too so openLinkText cannot create a new file.
    if (app.metadataCache.getFirstLinkpathDest(target, sourcePath) === null) {
      new Notice(target ? `No note matching "${target}" in the vault.` : "No active note for this link.");
      return;
    }

    void app.workspace.openLinkText(href, sourcePath, panePreference(event));
  }

  function formatToolName(name: string): string {
    return name.replace(/_/g, " ");
  }

  /**
   * Short, readable label for a vault path: the file name, without the `.md`
   * that every note carries. The full path stays in the link's tooltip.
   */
  function fileLabel(path: string): string {
    const name = path.split("/").pop() ?? path;
    return name.endsWith(".md") ? name.slice(0, -3) : name;
  }

  /**
   * Open the note a tool touched, so a result can be navigated back to.
   *
   * `getLeaf()` with the event's modifiers matches Obsidian's own links —
   * plain click reuses the last main-area pane, mod-click opens a tab/split.
   */
  function openPath(path: string, event: MouseEvent): void {
    event.preventDefault();
    const file = app.vault.getFileByPath(path);
    if (!file) {
      new Notice(`${path} is no longer in the vault.`);
      return;
    }
    void app.workspace.getLeaf(panePreference(event)).openFile(file);
  }

  function truncate(str: string, max: number): string {
    if (str.length <= max) return str;
    return str.substring(0, max) + "\n... (truncated)";
  }

  // Cap the rendered diff for very large edits: bounds the DOM and the O(n*m)
  // line diff, mirroring the 2000-char truncate on the plain result fallback.
  // Keyed on before/after, so it applies to any future edit type too.
  const MAX_DIFF_CHARS = 6000;
  function diffTooLarge(d: { before: string; after: string }): boolean {
    return d.before.length + d.after.length > MAX_DIFF_CHARS;
  }
</script>

<div class="ochat-container">
  <!-- Header -->
  <div class="ochat-header">
    <div class="ochat-header-left">
      {#if sessions.length > 1}
        <select
          class="ochat-session-select"
          aria-label="Active chat"
          value={activeSessionId}
          onchange={handleSessionChange}
        >
          {#each sessions as s (s.id)}
            <option value={s.id}>{s.title}</option>
          {/each}
        </select>
      {:else}
        <span class="ochat-header-title">Chat</span>
      {/if}
      <span class="ochat-header-model">{displayModel || "No model"}</span>
    </div>
    <div class="ochat-header-actions">
      <button class="ochat-clear-btn" onclick={onNewSession} aria-label="New chat">New</button>
      <button class="ochat-clear-btn" onclick={onClear}>Clear</button>
    </div>
  </div>

  <!-- Messages -->
  <div class="ochat-messages" bind:this={messagesEl}>
    {#each messages as msg (msg.id)}
      {#if msg.type === "user"}
        {#if msg.selection}
          <!-- The selection sent with this message: a chip above it, tap to read -->
          <details class="ochat-msg-selection">
            <summary>
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path><path d="M13 8H7"></path><path d="M17 12H7"></path></svg>
              <span class="ochat-msg-selection-label">Selection from {msg.selection.filePath.split("/").pop() || "note"}</span>
            </summary>
            <div class="ochat-msg-selection-full">{msg.selection.text}</div>
          </details>
        {/if}
        <div class="ochat-msg ochat-user-msg">
          <div class="ochat-msg-content">{msg.text}</div>
        </div>

      {:else if msg.type === "assistant"}
        <div class="ochat-msg ochat-assistant-msg">
          <div class="ochat-msg-content" use:markdown={msg.text ?? ""}></div>
        </div>

      {:else if msg.type === "tool-call"}
        <div class="ochat-tool-call">
          <div class="ochat-tool-status">
            <span class="ochat-spinner"></span>
            <span class="ochat-tool-name">{formatToolName(msg.toolName ?? "")}</span>
          </div>
          <details class="ochat-tool-details">
            <summary>Parameters</summary>
            <pre class="ochat-tool-json">{JSON.stringify(msg.toolInput, null, 2)}</pre>
          </details>
        </div>

      {:else if msg.type === "tool-result"}
        <div class="ochat-tool-call">
          <div class="ochat-tool-status">
            <span class={msg.toolResult?.isError ? "ochat-tool-error" : "ochat-tool-success"}>
              {msg.toolResult?.isError ? "\u2718" : "\u2714"}
            </span>
            <span class="ochat-tool-name">{formatToolName(msg.toolName ?? "")}</span>
            {#if msg.toolResult?.path}
              {@const path = msg.toolResult.path}
              <a
                class="ochat-file-link"
                href={path}
                title={path}
                onclick={(e) => openPath(path, e)}
                onauxclick={(e) => e.button === 1 && openPath(path, e)}
              >{fileLabel(path)}</a>
            {/if}
          </div>
          <details class="ochat-tool-details">
            <summary>{msg.toolResult?.isError ? "Error" : "Result"}</summary>
            {#if msg.toolResult?.diff && !diffTooLarge(msg.toolResult.diff)}
              {@const diffPath = msg.toolResult.diff.path}
              {#if msg.toolResult.result}
                <div class="ochat-diff-summary">{msg.toolResult.result}</div>
              {/if}
              <div class="ochat-diff">
                <a
                  class="ochat-diff-path ochat-file-link"
                  href={diffPath}
                  title={diffPath}
                  onclick={(e) => openPath(diffPath, e)}
                  onauxclick={(e) => e.button === 1 && openPath(diffPath, e)}
                >{diffPath}</a>
                {#each lineDiff(msg.toolResult.diff.before, msg.toolResult.diff.after) as row}
                  <div class="ochat-diff-row ochat-diff-{row.type}">
                    <span class="ochat-diff-gutter">{row.type === "add" ? "+" : row.type === "del" ? "-" : " "}</span><span class="ochat-diff-text">{row.text}</span>
                  </div>
                {/each}
              </div>
            {:else}
              <pre class="ochat-tool-json">{truncate(msg.toolResult?.result ?? "", 2000)}</pre>
            {/if}
          </details>
        </div>

      {:else if msg.type === "error"}
        <div class="ochat-msg ochat-error-msg">
          <div class="ochat-msg-content">{msg.text}</div>
        </div>

      {:else if msg.type === "thinking"}
        <div class="ochat-thinking">
          <span class="ochat-dot"></span>
          <span class="ochat-dot"></span>
          <span class="ochat-dot"></span>
        </div>
      {/if}
    {/each}
  </div>

  <!-- Selection pill -->
  {#if selection}
    <div class="ochat-selection-pill">
      <div class="ochat-selection-content">
        <span class="ochat-selection-label">Selection from {selection.filePath.split("/").pop()}</span>
        <span class="ochat-selection-preview">{selection.text.substring(0, 80)}{selection.text.length > 80 ? "..." : ""}</span>
      </div>
      <button
        class="ochat-selection-dismiss"
        onclick={() => selection = null}
        aria-label="Remove selection"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
      </button>
    </div>
  {/if}

  <!-- Keep the live region mounted so assistive technology announces the change. -->
  <div role="status" aria-atomic="true">
    {#if askUserResolve}
      <div class="ochat-answer-status">Waiting for your answer</div>
    {/if}
  </div>
  {#if askUserResolve && askUserOptions.length > 0}
    <div class="ochat-answer-options" role="group" aria-label="Suggested answers">
      {#each askUserOptions as choice (choice.questionId + ":" + choice.text)}
        <button
          type="button"
          class="ochat-answer-option"
          onmousedown={keepFocus}
          onclick={() => handleAskUserOption(choice)}
        >{choice.text}</button>
      {/each}
    </div>
  {/if}

  <!-- Input bar -->
  <div class="ochat-input-bar">
    <textarea
      class="ochat-input"
      bind:this={textareaEl}
      bind:value={inputText}
      {placeholder}
      aria-label={askUserResolve ? "Answer the question" : "Chat message"}
      rows="1"
      onkeydown={handleKeydown}
      oninput={autoGrow}
    ></textarea>
    {#if inputEnabled}
      <button
        class="ochat-send-btn"
        onmousedown={keepFocus}
        onclick={handleSend}
        aria-label={askUserResolve ? "Send answer" : "Send message"}
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
      </button>
    {:else}
      <button
        class="ochat-send-btn ochat-stop-btn"
        onmousedown={keepFocus}
        onclick={onStop}
        aria-label="Stop generation"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="4" y="4" width="16" height="16" rx="2"></rect></svg>
      </button>
    {/if}
  </div>
</div>

<style>
  /* ─── Container ─────────────────────────────────────────────────────── */
  .ochat-container {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  /* ─── Header ────────────────────────────────────────────────────────── */
  .ochat-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    border-bottom: 1px solid var(--background-modifier-border);
    flex-shrink: 0;
  }

  .ochat-header-left {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .ochat-header-title {
    font-weight: var(--font-weight-bold, 600);
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
  }

  .ochat-header-model {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
  }

  .ochat-header-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  /*
   * A native select keeps the switcher usable on mobile (where Obsidian
   * renders the chat as a slide-in panel) without building a custom menu.
   */
  .ochat-session-select {
    font-weight: var(--font-weight-bold, 600);
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
    background: none;
    border: none;
    padding: 0;
    max-width: 15ch;
    cursor: pointer;
  }

  .ochat-clear-btn {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    background: none;
    border: none;
    cursor: pointer;
    padding: 4px 8px;
    border-radius: var(--radius-s);
  }

  .ochat-clear-btn:hover {
    background: var(--background-modifier-hover);
    color: var(--text-normal);
  }

  /* ─── Messages ──────────────────────────────────────────────────────── */
  .ochat-messages {
    flex: 1 1 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-msg {
    max-width: 90%;
    padding: 8px 12px;
    border-radius: var(--radius-m);
    line-height: 1.5;
    word-wrap: break-word;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-user-msg {
    align-self: flex-end;
    background: var(--interactive-accent);
    color: var(--text-on-accent);
    border-bottom-right-radius: var(--radius-s);
  }

  .ochat-msg-selection {
    align-self: flex-end;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    max-width: 90%;
    margin-bottom: -4px;
    font-size: var(--font-ui-smaller);
  }

  .ochat-msg-selection summary {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    padding: 2px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-l);
    color: var(--text-muted);
    cursor: pointer;
    list-style: none;
  }

  .ochat-msg-selection summary::-webkit-details-marker {
    display: none;
  }

  .ochat-msg-selection summary:hover,
  .ochat-msg-selection[open] summary {
    color: var(--text-normal);
    border-color: var(--interactive-accent);
  }

  .ochat-msg-selection summary svg {
    flex-shrink: 0;
  }

  .ochat-msg-selection-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-msg-selection-full {
    margin-top: 4px;
    padding: 6px 10px;
    max-height: 240px;
    overflow-y: auto;
    border-left: 2px solid var(--background-modifier-border);
    border-radius: var(--radius-s);
    background: var(--background-secondary);
    color: var(--text-muted);
    white-space: pre-wrap;
    word-wrap: break-word;
    overflow-wrap: anywhere;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-assistant-msg {
    align-self: flex-start;
    background: var(--background-secondary);
    color: var(--text-normal);
    border-bottom-left-radius: var(--radius-s);
  }

  .ochat-assistant-msg :global(p:first-child) {
    margin-top: 0;
  }

  .ochat-assistant-msg :global(p:last-child) {
    margin-bottom: 0;
  }

  .ochat-error-msg {
    align-self: flex-start;
    background: var(--background-secondary);
    color: var(--text-error);
    border-left: 3px solid var(--text-error);
    font-size: var(--font-ui-smaller);
    max-width: 90%;
  }

  /* ─── Tool Calls ────────────────────────────────────────────────────── */
  .ochat-tool-call {
    align-self: flex-start;
    padding: 6px 10px;
    background: var(--background-secondary-alt);
    border-radius: var(--radius-s);
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    max-width: 90%;
  }

  .ochat-tool-status {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .ochat-tool-name {
    font-weight: 500;
    flex-shrink: 0;
  }

  /* The path a tool acted on: click to open the note. Ellipsized rather than
     wrapped, so a deep path never pushes the row wider than the pane. */
  .ochat-file-link {
    color: var(--link-color);
    text-decoration: none;
    cursor: pointer;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ochat-file-link:hover {
    color: var(--link-color-hover, var(--link-color));
    text-decoration: underline;
  }

  .ochat-tool-success {
    color: var(--text-success);
  }

  .ochat-tool-error {
    color: var(--text-error);
  }

  .ochat-tool-details {
    margin-top: 4px;
  }

  .ochat-tool-details summary {
    cursor: pointer;
    color: var(--text-faint);
    font-size: var(--font-ui-smaller);
  }

  .ochat-tool-json {
    margin: 4px 0 0;
    padding: 6px 8px;
    background: var(--background-primary);
    border-radius: var(--radius-s);
    font-size: 11px;
    max-height: 150px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  /* ─── Edit Diff ─────────────────────────────────────────────────────── */
  .ochat-diff-summary {
    margin-top: 4px;
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
    white-space: pre-wrap;
  }

  .ochat-diff {
    margin-top: 6px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-s);
    overflow: hidden;
    font-family: var(--font-monospace);
    font-size: 11px;
    line-height: 1.5;
  }

  .ochat-diff-path {
    display: block;
    padding: 3px 8px;
    background: var(--background-secondary);
    border-bottom: 1px solid var(--background-modifier-border);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-diff-row {
    display: flex;
    white-space: pre-wrap;
    word-break: break-word;
    /* Text stays high-contrast; only the background is tinted. */
    color: var(--text-normal);
  }

  .ochat-diff-gutter {
    flex: 0 0 1.4em;
    text-align: center;
    user-select: none;
    font-weight: 600;
  }

  .ochat-diff-text {
    flex: 1 1 auto;
  }

  /* Subtle background tint + colored gutter sign, à la Claude Code / GitHub.
     Low-opacity tints read correctly in both light and dark themes. */
  .ochat-diff-add {
    background: rgba(46, 160, 67, 0.18);
  }
  .ochat-diff-add .ochat-diff-gutter {
    color: var(--color-green);
  }

  .ochat-diff-del {
    background: rgba(248, 81, 73, 0.18);
  }
  .ochat-diff-del .ochat-diff-gutter {
    color: var(--color-red);
  }

  .ochat-diff-ctx {
    color: var(--text-muted);
  }
  .ochat-diff-ctx .ochat-diff-gutter {
    color: var(--text-faint);
  }

  /* ─── Spinner ───────────────────────────────────────────────────────── */
  .ochat-spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid var(--text-faint);
    border-top-color: var(--interactive-accent);
    border-radius: 50%;
    animation: ochat-spin 0.6s linear infinite;
  }

  @keyframes ochat-spin {
    to { transform: rotate(360deg); }
  }

  /* ─── Thinking Dots ─────────────────────────────────────────────────── */
  .ochat-thinking {
    align-self: flex-start;
    display: flex;
    gap: 4px;
    padding: 8px 12px;
  }

  .ochat-dot {
    width: 8px;
    height: 8px;
    background: var(--text-faint);
    border-radius: 50%;
    animation: ochat-pulse 1.4s ease-in-out infinite;
  }

  .ochat-dot:nth-child(2) {
    animation-delay: 0.2s;
  }

  .ochat-dot:nth-child(3) {
    animation-delay: 0.4s;
  }

  @keyframes ochat-pulse {
    0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
    40% { opacity: 1; transform: scale(1); }
  }

  /* ─── Input Bar ─────────────────────────────────────────────────────── */
  .ochat-answer-status {
    padding: 6px 12px;
    border-top: 1px solid var(--background-modifier-border);
    background: var(--background-secondary);
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    font-weight: var(--font-semibold);
  }

  .ochat-answer-options {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 4px 12px 8px;
    background: var(--background-secondary);
    flex-shrink: 0;
    max-height: 160px;
    overflow-y: auto;
  }

  .ochat-answer-option {
    height: auto;
    min-height: 44px;
    text-align: start;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
    border: 1px solid var(--background-modifier-border);
    border-radius: 16px;
    padding: 6px 12px;
    background: var(--background-primary);
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    cursor: pointer;
  }

  .ochat-answer-option:focus-visible {
    outline: 2px solid var(--interactive-accent);
    outline-offset: 2px;
  }

  .ochat-input-bar {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 8px 12px;
    padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid var(--background-modifier-border);
    background: transparent;
    flex-shrink: 0;
  }

  .ochat-input {
    flex: 1;
    resize: none;
    border: 1.5px solid var(--background-modifier-border-hover, var(--background-modifier-border));
    border-radius: 20px;
    padding: 8px 16px;
    font-size: var(--font-ui-medium);
    font-family: var(--font-interface);
    background-color: var(--background-secondary);
    color: var(--text-normal);
    line-height: 1.4;
    max-height: 300px;
    overflow-y: auto;
    box-shadow: none;
  }

  .ochat-input:focus {
    outline: none;
    border-color: var(--interactive-accent);
    box-shadow: none;
  }

  .ochat-send-btn {
    width: 34px;
    height: 34px;
    min-width: 34px;
    min-height: 34px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background-color: var(--interactive-accent);
    color: var(--text-on-accent);
    cursor: pointer;
    flex-shrink: 0;
    box-shadow: none;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 1px;
  }

  .ochat-send-btn:hover {
    background-color: var(--interactive-accent-hover);
  }

  .ochat-send-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .ochat-stop-btn {
    background-color: var(--text-error);
  }

  .ochat-stop-btn:hover {
    background-color: var(--text-error);
    opacity: 0.85;
  }

  /* ─── Selection Pill ─────────────────────────────────────────────────── */
  .ochat-selection-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 8px 8px 0;
    padding: 6px 10px;
    background: var(--background-secondary);
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .ochat-selection-content {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .ochat-selection-label {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    font-weight: 500;
  }

  .ochat-selection-preview {
    font-size: var(--font-ui-smaller);
    color: var(--text-faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-selection-dismiss {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--background-modifier-hover);
    color: var(--text-muted);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .ochat-selection-dismiss:hover {
    background: var(--background-modifier-border);
    color: var(--text-normal);
  }

  /* ─── Responsive ────────────────────────────────────────────────────── */
  @media (max-width: 768px) {
    .ochat-msg {
      max-width: 95%;
    }

    .ochat-input-bar {
      gap: 10px;
      padding: 10px 12px;
      padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
    }

    .ochat-input {
      font-size: 16px; /* Prevents iOS zoom on focus */
      padding: 10px 16px;
      border-radius: 22px;
    }

    .ochat-send-btn {
      width: 36px;
      height: 36px;
      min-width: 36px;
      min-height: 36px;
    }
  }
</style>
