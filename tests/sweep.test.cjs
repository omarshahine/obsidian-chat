const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, mocks = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText,
    {exports, require: name => { if (name in mocks) return mocks[name]; throw Error(name); }, console, ...globals});
  return exports;
}
const registry = load('src/tools/registry.ts');
function executor(globals) { return load('src/tools/executor.ts', {obsidian: {normalizePath: p => p, TFile: class {}}, './registry': registry}, globals).executeTool; }
for (const hasMatches of [true, false]) {
  test('content search preserves matches across unreadable notes: ' + hasMatches, async () => {
    const files = [
      ...(hasMatches ? [{path: 'match.png', extension: 'png'}] : []),
      {path: 'unreadable.md', extension: 'md'},
      {path: 'readable.md', extension: 'md'},
    ];
    const result = await executor()({vault: {
      getFiles: () => files,
      cachedRead: async file => {
        if (file.path === 'unreadable.md') throw Error('read failed');
        return hasMatches ? 'a match in the note' : 'unrelated content';
      },
    }}, 'search_vault', {query: 'match', searchContent: true}, () => {});
    assert.equal(result.isError, false);
    assert.match(result.result, /Search incomplete: could not read 1 Markdown file/);
    if (hasMatches) {
      assert.match(result.result, /Found 2 result/);
      assert.match(result.result, /match.png/);
      assert.match(result.result, /readable.md: .*a match in the note/);
    } else {
      assert.match(result.result, /No results found/);
    }
  });
}
for (const newline of ['\n', '\r\n']) {
  test('frontmatter insertion respects delimiter lines and line endings ' + JSON.stringify(newline), async () => {
    let data = ['---', 'title: "a---b"', '---', 'body'].join(newline);
    const tool = executor();
    await tool({workspace: {getActiveFile: () => ({path: 'Note.md'})}, vault: {process: async (_, fn) => {data = fn(data);}}}, 'edit_document', {operation: 'insert', position: 'after_frontmatter', content: 'insert'}, () => {});
    assert.equal(data, ['---', 'title: "a---b"', '---', 'insert', 'body'].join(newline));
  });
}
test('filename search includes attachments without reading their contents', async () => {
  const files = [{path: 'image.png', extension: 'png'}, {path: 'Note.md', extension: 'md'}];
  const result = await executor()({vault: {getFiles: () => files, getMarkdownFiles: () => files.slice(1), cachedRead: async file => {assert.equal(file.extension, 'md'); return 'image';}}}, 'search_vault', {query: 'image', searchContent: true}, () => {});
  assert.match(result.result, /image.png/);
  assert.match(result.result, /Note.md/);
});
test('daily note date is local while ISO remains UTC', async () => {
  class LocalDate extends Date { constructor() {super('2026-01-02T01:00:00Z');} getFullYear(){return 2026;} getMonth(){return 0;} getDate(){return 1;} }
  const result = await executor({Date: LocalDate})({}, 'get_current_datetime', {}, () => {});
  assert.match(result.result, /Date: 2026-01-01/);
  assert.match(result.result, /ISO: 2026-01-02T01:00:00.000Z/);
});
test('OpenAI refusal remains visible in text order', async () => {
  const api = load('src/api/openai.ts', {obsidian: {requestUrl: async () => ({status: 200, json: {output: [{type: 'message', content: [{type: 'output_text', text: 'before'}, {type: 'refusal', refusal: 'declined'}, {type: 'output_text', text: 'after'}]}]}})}});
  const response = await api.sendOpenAIMessage({}, [], [], '', {});
  assert.equal(response.content.map(p => p.text).join('|'), 'before|declined|after');
});
test('large diffs preserve context around small edits, including blank lines', () => {
  const {lineDiff} = load('src/util/diff.ts');
  const before = Array.from({length: 1100}, (_, i) => 'line ' + i);
  for (const replacement of ['changed', '']) {
    const after = [...before]; after[550] = replacement;
    const rows = lineDiff(before.join('\n'), after.join('\n'));
    assert.equal(rows.filter(r => r.type === 'ctx').length, 1099);
    assert.equal(rows.find(r => r.type === 'del').text, 'line 550');
    assert.equal(rows.find(r => r.type === 'add').text, replacement);
  }
  assert.equal(lineDiff(before.join('\n'), before.join('\n')).length, 1100);
  const rows = lineDiff(before.join('\n'), Array(1100).fill('other').join('\n'));
  assert.equal(rows.length, 2200);
});
test('attachment matches do not consume the note search quota', async () => {
  const files = [
    ...Array.from({length: 4}, (_, i) => ({path: 'match' + i + '.png', extension: 'png'})),
    {path: 'match.md', extension: 'md'}, {path: 'content.md', extension: 'md'},
  ];
  const result = await executor()({vault: {getFiles: () => files, cachedRead: async () => 'match'}}, 'search_vault', {query: 'match', searchContent: true, limit: 2}, () => {});
  assert.match(result.result, /Found 2 result/);
  assert.match(result.result, /match.md/);
  assert.match(result.result, /content.md/);
  assert.doesNotMatch(result.result, /\.png/);
});

test('attachments fill only remaining search slots after notes', async () => {
  const files = [
    {path: 'match0.png', extension: 'png'},
    {path: 'match1.png', extension: 'png'},
    {path: 'match.md', extension: 'md'},
  ];
  const result = await executor()({vault: {getFiles: () => files}}, 'search_vault', {query: 'match', limit: 2}, () => {});
  assert.equal(result.result, 'Found 2 result(s):\n- match.md\n- match0.png');
});

function pluginFixture(adapter = {}) {
  const notices = [];
  const types = load('src/types.ts');
  const {default: Plugin} = load('src/main.ts', {obsidian: {Plugin: class {}, Notice: function(text) {notices.push(text);}}, './types': types, './settings': {}, './ui/chat-view': {}, './sessions': {}});
  const plugin = new Plugin();
  plugin.app = {vault: {configDir: '.config', adapter}, secretStorage: {getSecret: () => ''}};
  plugin.manifest = {dir: '.config/plugins/obsidian-chat', id: 'obsidian-chat'};
  plugin.sessions = {toPersisted: () => ({sessions: []}), restore: data => {plugin.restored = data;}};
  return {plugin, notices};
}
for (const provider of ['anthropic', 'openai', 'custom']) {
  test('settings preserve empty model and migrate missing model for ' + provider, async () => {
    const {plugin} = pluginFixture();
    plugin.loadData = async () => ({provider, model: ''});
    await plugin.loadSettings();
    assert.equal(plugin.settings.model, '');
    plugin.loadData = async () => ({provider});
    await plugin.loadSettings();
    assert.equal(plugin.settings.model, provider === 'anthropic' ? 'claude-sonnet-4-6' : provider === 'openai' ? 'gpt-5.3-codex' : '');
  });
}
test('history writes use plugin directory and report failures', async () => {
  const paths = [];
  const {plugin, notices} = pluginFixture({write: async path => {paths.push(path); throw Error('unavailable');}});
  await plugin.saveChatHistory();
  assert.equal(paths[0], '.config/plugins/obsidian-chat/chat-state.json');
  assert.equal(notices.length, 1);
});
test('legacy history migrates only when current history is absent', async () => {
  const writes = [];
  const {plugin} = pluginFixture({exists: async path => path.startsWith('.obsidian/'), read: async () => '{"sessions":[]}', write: async path => writes.push(path)});
  await plugin.loadChatHistory();
  assert.ok(plugin.restored);
  assert.equal(writes[0], '.config/plugins/obsidian-chat/chat-state.json');
});
test('stopped API request cannot overwrite a newer OpenAI chain', async () => {
  const pending = [];
  const {AgentLoop} = load('src/agent/loop.ts', {'../api/client': {sendMessage: (...args) => new Promise(resolve => pending.push({state: args[4], resolve}))}, '../api/openai': {clearOpenAIState: s => {s.previousResponseId = null;}}, '../tools/registry': {TOOL_DEFINITIONS: []}, '../tools/executor': {}, './context': {buildContext: () => ({})}, './system-prompt': {buildSystemPrompt: () => '', buildContextMessage: () => ''}, obsidian: {}});
  const loop = new AgentLoop({}, {});
  const callbacks = {onThinking(){}, onResponse(){}, onError(){}};
  const old = loop.run('old', callbacks);
  loop.clear();
  const current = loop.run('current', callbacks);
  pending[1].state.previousResponseId = 'current'; pending[1].resolve({content: []}); await current;
  pending[0].state.previousResponseId = 'stale'; pending[0].resolve({content: []}); await old;
  assert.equal(loop.exportOpenAIState().previousResponseId, 'current');
});

function settingsFixture() {
  const controls = new Map(), pending = [], notices = [];
  class Setting {
    constructor() {this.name = '';}
    setName(name) {this.name = name; return this;}
    setDesc() {return this;}
    addDropdown(fn) {const c = {addOption(){return this;}, setValue(){return this;}, onChange(fn){this.change = fn; return this;}}; fn(c); controls.set(this.name, c); return this;}
    addText(fn) {fn({inputEl: {}, setPlaceholder(){return this;}, setValue(){return this;}, onChange(){return this;}}); return this;}
    addToggle(fn) {fn({setValue(){return this;}, setDisabled(){return this;}, onChange(){return this;}}); return this;}
    addButton(fn) {const c = {setIcon(){return this;}, setTooltip(){return this;}, setButtonText(){return this;}, setDisabled(){return this;}, onClick(fn){this.click = fn; return this;}}; fn(c); controls.set(this.name + ' button', c); return this;}
  }
  const {ChatSettingTab} = load('src/settings.ts', {obsidian: {Setting, PluginSettingTab: class {constructor(){this.containerEl = {empty(){}, createEl(){}};}}, Notice: function(text){notices.push(text);}, requestUrl: () => new Promise(resolve => pending.push(resolve))}});
  const plugin = {settings: {provider: 'custom', baseUrl: 'https://example.invalid', apiKey: 'synthetic', model: ''}, saveSettings: async () => {}};
  const tab = new ChatSettingTab({}, plugin); tab.display();
  return {tab, plugin, pending, notices, refresh: () => controls.get('Model button').click()};
}
test('failed custom discovery reports failure and never selects a fallback', async () => {
  const f = settingsFixture(); const done = f.refresh();
  f.pending[0]({status: 403}); await done;
  assert.equal(f.plugin.settings.model, '');
  assert.match(f.notices.join(' '), /Failed to fetch models/);
});
for (const change of ['provider', 'baseUrl', 'apiKey', 'model', 'refresh']) {
  test('model refresh discards completion after ' + change + ' changes', async () => {
    const f = settingsFixture(); const old = f.refresh();
    let current;
    if (change === 'refresh') current = f.refresh();
    else f.plugin.settings[change] = change === 'provider' ? 'openai' : 'changed';
    f.pending[0]({status: 200, json: {data: [{id: 'stale-model'}]}}); await old;
    assert.notEqual(f.plugin.settings.model, 'stale-model');
    assert.equal(f.notices.length, 0);
    if (current) {f.pending[1]({status: 200, json: {data: [{id: 'current-model'}]}}); await current; assert.equal(f.plugin.settings.model, 'current-model');}
  });
}

test('current history takes precedence over legacy history', async () => {
  const reads = [], writes = [];
  const {plugin} = pluginFixture({exists: async () => true, read: async path => {reads.push(path); return '{"sessions":[]}';}, write: async path => writes.push(path)});
  await plugin.loadChatHistory();
  assert.deepEqual(reads, ['.config/plugins/obsidian-chat/chat-state.json']);
  assert.deepEqual(writes, []);
});
test('empty successful custom discovery does not auto-select fallback models', async () => {
  const f = settingsFixture(); const done = f.refresh();
  f.pending[0]({status: 200, json: {data: []}}); await done;
  assert.equal(f.plugin.settings.model, '');
  assert.deepEqual(f.notices, ['Loaded 0 models']);
});

test('history save failures notify once until storage recovers', async () => {
  let failing = true;
  const {plugin, notices} = pluginFixture({write: async () => {if (failing) throw Error('unavailable');}});
  await plugin.saveChatHistory(); await plugin.saveChatHistory();
  assert.equal(notices.length, 1);
  failing = false; await plugin.saveChatHistory();
  failing = true; await plugin.saveChatHistory();
  assert.equal(notices.length, 2);
});
for (const provider of ['anthropic', 'custom']) {
  for (const outcome of ['failed', 'stopped']) {
    test(provider + ' ' + outcome + ' turn invalidates the previous OpenAI chain', async () => {
      let reject;
      const settings = {provider};
      const {AgentLoop} = load('src/agent/loop.ts', {
        '../api/client': {sendMessage: () => new Promise((_, fail) => {reject = fail;})},
        '../api/openai': {clearOpenAIState: s => {s.previousResponseId = null;}},
        '../tools/registry': {TOOL_DEFINITIONS: []}, '../tools/executor': {},
        './context': {buildContext: () => ({})}, './system-prompt': {buildSystemPrompt: () => '', buildContextMessage: () => ''}, obsidian: {},
      });
      const loop = new AgentLoop({}, settings);
      loop.openaiState.previousResponseId = 'previous';
      const run = loop.run('message', {onThinking(){}, onResponse(){}, onError(){}});
      if (outcome === 'stopped') loop.abort();
      reject(new Error('failed')); await run;
      assert.equal(loop.exportOpenAIState().previousResponseId, null);
    });
  }
}

test('search stops visiting files once notes fill the total limit', async () => {
  function* files() {
    yield {path: 'match.png', extension: 'png'};
    yield {path: 'match2.png', extension: 'png'};
    yield {path: 'match.md', extension: 'md'};
    yield {get extension() {throw Error('visited after note quota filled');}};
  }
  const result = await executor()({vault: {getFiles: files}}, 'search_vault', {query: 'match', limit: 1}, () => {});
  assert.equal(result.result, 'Found 1 result(s):\n- match.md');
});
test('large one-sided trimmed diffs avoid LCS allocation', () => {
  class NoLcsArray extends Array {
    static from() {throw Error('unexpected LCS allocation');}
  }
  const {lineDiff} = load('src/util/diff.ts', {}, {Array: NoLcsArray});
  const large = ['first', ...Array(400000).fill('removed'), 'last'].join('\n');
  const small = 'first\nlast';
  for (const [before, after, type] of [[large, small, 'del'], [small, large, 'add']]) {
    const rows = lineDiff(before, after);
    assert.equal(rows.length, 400002);
    assert.equal(rows[0].type, 'ctx');
    assert.equal(rows.at(-1).type, 'ctx');
    assert.equal(rows.slice(1, -1).every(row => row.type === type && row.text === 'removed'), true);
  }
});

for (const [limit, expected] of [[0, 1], [0.5, 1], [1.5, 1], [-1, 1], [NaN, 10], [Infinity, 10]]) {
  test('attachment-only search normalizes limit ' + limit, async () => {
    const files = Array.from({length: 15}, (_, i) => ({path: 'match' + i + '.png', extension: 'png'}));
    const result = await executor()({vault: {getFiles: () => files}}, 'search_vault', {query: 'match', limit}, () => {});
    assert.equal(result.result, 'Found ' + expected + ' result(s):\n' + files.slice(0, expected).map(file => '- ' + file.path).join('\n'));
  });
}
test('large diff without common edges does not slice input arrays', () => {
  const {lineDiff} = load('src/util/diff.ts');
  const before = Array(1100).fill('before');
  const after = Array(1100).fill('after');
  for (const lines of [before, after]) lines.slice = () => {throw Error('unnecessary input copy');};
  const rows = lineDiff({split: () => before}, {split: () => after});
  assert.equal(rows.length, 2200);
  assert.equal(rows.slice(0, 1100).every(row => row.type === 'del'), true);
  assert.equal(rows.slice(1100).every(row => row.type === 'add'), true);
});


test('ask_user legacy calls keep question-only behavior and options return a string answer', async () => {
  const tool = registry.TOOL_DEFINITIONS.find(t => t.name === 'ask_user');
  assert.deepEqual(Array.from(tool.inputSchema.required), ['question']);
  assert.equal(tool.inputSchema.properties.options.type, 'array');
  const calls = [];
  const answer = async (question, options) => {
    calls.push({question, options: options === undefined ? undefined : Array.from(options)});
    return 'a different answer';
  };
  const legacy = await executor()({}, 'ask_user', {question: 'Which?'}, answer);
  const choices = await executor()({}, 'ask_user',
    {question: 'Which?', options: [' First ', 'Second']}, answer);
  assert.deepEqual(calls, [
    {question: 'Which?', options: undefined},
    {question: 'Which?', options: ['First', 'Second']},
  ]);
  assert.equal(legacy.result, 'a different answer');
  assert.equal(choices.result, 'a different answer');
  assert.equal(choices.isError, false);
});

test('ask_user refuses invalid choices without pausing the user', async () => {
  const invalid = [null, 'yes', [], ['one'], ['a', ' a '], ['a', 2], ['a', ' '],
    ['a', 'b'.repeat(121)], ['1','2','3','4','5','6','7']];
  for (const options of invalid) {
    let called = false;
    const result = await executor()({}, 'ask_user', {question: 'Which?', options}, () => {called = true;});
    assert.equal(result.isError, true, JSON.stringify(options));
    assert.equal(called, false);
  }
});

test('OpenAI ask_user opts out of schema strictness to keep choices optional', async () => {
  let request;
  const api = load('src/api/openai.ts', {
    obsidian: {requestUrl: async options => {
      request = JSON.parse(options.body);
      return {status: 200, json: {output: []}};
    }},
  });
  const tool = registry.TOOL_DEFINITIONS.find(t => t.name === 'ask_user');
  await api.sendOpenAIMessage({}, [], [tool], '', {});
  assert.equal(request.tools[0].strict, false);
  assert.deepEqual(request.tools[0].parameters.required, ['question']);
});
