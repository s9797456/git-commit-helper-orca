import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import activate from './main.mjs';

const execFileP = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileP('git', args, { cwd, maxBuffer: 1024 * 1024 });
  return String(stdout || '').trim();
}

async function makeRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'commit-helper-orca-worker-'));
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test']);
  await writeFile(path.join(dir, 'a.txt'), 'one\n');
  await git(dir, ['add', '-A']);
  await git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'feat: initial']);
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, 'src', 'b.txt'), 'two\n');
  await git(dir, ['add', '-A']);
  await writeFile(path.join(dir, 'a.txt'), 'one\ntwo\n');
  return dir;
}

async function makeOrca(repo) {
  const handlers = new Map();
  const store = {
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    branchExamples: 'feat/00.01.00\nfeat/v00.01.01',
    tagRules: 'v1',
    stagedOnly: false,
    commitTypes: 'feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert',
    blockOnErrors: false,
    customPromptSuffix: '',
    diffBudget: 12000
  };
  const orca = {
    panels: {
      handle(name, fn) { handlers.set(name, fn); return { dispose() {} }; },
      post() {}
    },
    host: {
      async call(method, params) {
        switch (method) {
          case 'workspace.readContext': return { workspaceId: 'w1', branch: 'feature/PROJ-42-thing', displayName: 'test', terminals: [] };
          case 'workspace.list': return { workspaces: [{ id: 'w1', path: repo, hostId: 'local', branch: 'feature/PROJ-42-thing' }], truncated: false };
          case 'settings.get': return { settings: { ...store } };
          case 'settings.set': store[params.key] = params.value; return { ok: true };
          case 'secrets.get': return { value: null };
          case 'secrets.set': return { ok: true };
          case 'notifications.show': return { delivered: true };
          default: throw new Error('unexpected host call ' + method);
        }
      }
    }
  };
  await activate(orca);
  return { handlers, store };
}

function ctx() {
  return { panel: { id: 'test', surface: 'panel', contributionId: 'release' }, signal: new AbortController().signal };
}

async function invoke(handlers, name, input, context) {
  const handler = handlers.get(name);
  if (!handler) throw new Error('missing handler ' + name);
  return await handler(input, context || ctx());
}

test('worker registers the new 0.3.1 handlers', async () => {
  const repo = await makeRepo();
  try {
    const { handlers } = await makeOrca(repo);
    for (const name of ['validate', 'composeContext', 'composeMessage', 'generateMessage', 'cancelGenerate', 'fixMessage', 'listModels', 'useLocalPreset']) {
      assert.equal(handlers.has(name), true, 'missing ' + name);
    }
    assert.equal(handlers.has('suggest'), true);
    assert.equal(handlers.has('execute'), true);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('validate handler returns fallback validation and config source', async () => {
  const repo = await makeRepo();
  try {
    const { handlers } = await makeOrca(repo);
    const r = await invoke(handlers, 'validate', { message: 'feat: add thing.' });
    assert.equal(r.config.source, 'fallback');
    assert.equal(r.blockOnErrors, false);
    assert.ok(r.validation.issues.some((i) => i.rule === 'subject-full-stop'));
    assert.equal(r.validation.errorCount, 0);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('validate handler reads commitlint config and reports level-2 errors', async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, '.commitlintrc.json'), JSON.stringify({ extends: ['@commitlint/config-conventional'] }));
    const { handlers } = await makeOrca(repo);
    const r = await invoke(handlers, 'validate', { message: 'feat: add thing.' });
    assert.equal(r.config.source, 'commitlint');
    assert.ok(r.config.path.endsWith('.commitlintrc.json'));
    assert.ok(r.validation.issues.some((i) => i.rule === 'subject-full-stop' && i.severity === 'error'));
    assert.ok(r.validation.errorCount >= 1);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('composeContext suggests scopes, issue and types; composeMessage validates', async () => {
  const repo = await makeRepo();
  try {
    const { handlers } = await makeOrca(repo);
    const context = await invoke(handlers, 'composeContext', undefined);
    assert.equal(context.issue, 'PROJ-42');
    assert.ok(context.types.includes('feat'));
    assert.ok(context.scopes.includes('src'));
    assert.equal(context.scopeRestricted, false);

    const composed = await invoke(handlers, 'composeMessage', {
      type: 'feat', scope: 'src', subject: 'add b', body: '', breaking: false, breakingDescription: '', issue: 'PROJ-42'
    });
    assert.equal(composed.message, 'feat(src): add b\n\nRefs: PROJ-42');
    assert.deepEqual(composed.warnings, []);
    assert.equal(composed.validation.errorCount, 0);
    assert.equal(composed.validation.errorCount, 0);

    const breaking = await invoke(handlers, 'composeMessage', {
      type: 'feat', scope: 'src', subject: 'drop old', body: '', breaking: true, breakingDescription: '', issue: ''
    });
    assert.equal(breaking.message, 'feat(src)!: drop old\n\nBREAKING CHANGE: ');
    assert.ok(breaking.warnings.some((w) => /breaking/i.test(w)));
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('composeContext restricts scopes when scope-enum is configured', async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, '.commitlintrc.json'), JSON.stringify({
      rules: { 'scope-enum': [2, 'always', ['api', 'ui']] }
    }));
    const { handlers } = await makeOrca(repo);
    const context = await invoke(handlers, 'composeContext', undefined);
    assert.equal(context.scopeRestricted, true);
    assert.deepEqual(context.scopes, ['api', 'ui']);
    const bad = await invoke(handlers, 'composeMessage', { type: 'feat', scope: 'src', subject: 'x', issue: '' });
    assert.ok(bad.validation.issues.some((i) => i.rule === 'scope-enum'));
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('generateMessage sends the suffix and validates the response', async (t) => {
  const repo = await makeRepo();
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; await rm(repo, { recursive: true, force: true }); });
  const { handlers, store } = await makeOrca(repo);
  store.provider = 'ollama';
  store.baseUrl = 'http://127.0.0.1:11434/v1';
  store.model = 'qwen2.5-coder';
  store.customPromptSuffix = 'Use Chinese for the subject.';
  let promptSeen = '';
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions');
    const body = JSON.parse(init.body);
    promptSeen = body.messages[0].content;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'feat(src): add b' } }] }) };
  };
  const r = await invoke(handlers, 'generateMessage', { cancelKey: 'gen-ok' }, ctx());
  assert.equal(r.message, 'feat(src): add b');
  assert.match(promptSeen, /Use Chinese for the subject\./);
  assert.match(promptSeen, /Allowed types: /);
  assert.equal(r.validation.errorCount, 0);
  assert.equal(r.blockOnErrors, false);
  assert.equal(r.config.source, 'fallback');
});

test('generateMessage can be cancelled while the provider request is in flight', async (t) => {
  const repo = await makeRepo();
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; await rm(repo, { recursive: true, force: true }); });
  const { handlers, store } = await makeOrca(repo);
  store.provider = 'ollama';
  store.baseUrl = 'http://127.0.0.1:11434/v1';
  store.model = 'qwen2.5-coder';
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    markStarted();
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    });
  });
  const pending = invoke(handlers, 'generateMessage', { cancelKey: 'gen-cancel' }, ctx());
  await started;
  const cancelled = await invoke(handlers, 'cancelGenerate', { cancelKey: 'gen-cancel' }, ctx());
  assert.equal(cancelled.cancelled, true);
  await assert.rejects(pending, (e) => e && e.code === 'cancelled');
  assert.equal((await invoke(handlers, 'cancelGenerate', { cancelKey: 'gen-cancel' }, ctx())).cancelled, false);
});

test('listModels and useLocalPreset support Ollama without a key', async (t) => {
  const repo = await makeRepo();
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; await rm(repo, { recursive: true, force: true }); });
  const { handlers, store } = await makeOrca(repo);
  const preset = await invoke(handlers, 'useLocalPreset', { preset: 'ollama' }, ctx());
  assert.equal(preset.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(store.provider, 'ollama');
  assert.equal(store.baseUrl, 'http://127.0.0.1:11434/v1');

  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/models');
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'qwen2.5-coder:7b' }] }) };
  };
  const models = await invoke(handlers, 'listModels', undefined, ctx());
  assert.deepEqual(models.models, ['qwen2.5-coder:7b']);
  assert.equal(models.provider, 'ollama');
});

test('execute blocks a commit when blockOnErrors is on and commitlint has errors', async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, '.commitlintrc.json'), JSON.stringify({
      rules: { 'type-enum': [2, 'always', ['feat']] }
    }));
    const { handlers, store } = await makeOrca(repo);
    store.blockOnErrors = true;
    await assert.rejects(
      () => invoke(handlers, 'execute', {
        branchName: 'feat/test-block', commitMessage: 'chore: x', commit: true, push: false, tag: false
      }, ctx()),
      /commitlint errors/i
    );
    // No branch was created by the blocked call.
    const branchOutput = await git(repo, ['branch', '--format=%(refname:short)']);
    assert.equal(branchOutput.includes('feat/test-block'), false);
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('mechanical fix handler is wired to the fixed-message logic', async () => {
  const repo = await makeRepo();
  try {
    const { handlers } = await makeOrca(repo);
    const r = await invoke(handlers, 'fixMessage', {
      message: 'feat: x.',
      issues: [{ rule: 'subject-full-stop' }]
    }, ctx());
    assert.equal(r.message, 'feat: x');
    assert.ok(r.applied.includes('subject-full-stop'));
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('fixMessage revalidates after whitespace trim and then removes the exposed period', async () => {
  const repo = await makeRepo();
  try {
    await writeFile(path.join(repo, '.commitlintrc.json'), JSON.stringify({
      rules: { 'header-trim': [2, 'always'], 'subject-full-stop': [2, 'never', '.'] }
    }));
    const { handlers } = await makeOrca(repo);
    const r = await invoke(handlers, 'fixMessage', { message: 'feat: x.   ' }, ctx());
    assert.equal(r.message, 'feat: x');
    assert.ok(r.applied.includes('subject-full-stop'));
    assert.equal(r.validation.errorCount, 0);
  } finally { await rm(repo, { recursive: true, force: true }); }
});
