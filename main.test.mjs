import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_COMMIT_TYPES,
  LOCAL_PRESETS,
  parseSimpleYaml,
  normalizeCommitTypes,
  resolveCommitlintConfig,
  normalizeCommitlintRules,
  fallbackRules,
  loadCommitlintConfig,
  buildValidationSetup,
  parseCommitMessage,
  validateCommitMessage,
  composeCommitMessage,
  composeWarnings,
  extractIssueKey,
  collectScopeCandidates,
  budgetDiff,
  splitDiffByFile,
  llmUrlProblem,
  effectiveBaseUrl,
  callProvider,
  discoverModels,
  buildCommitMessagePrompt,
  normalizeGeneratedMessage,
  mechanicalFix
} from './main.mjs';

function tempProject(files) {
  return mkdtemp(path.join(os.tmpdir(), 'commit-helper-orca-test-')).then(async (dir) => {
    for (const [name, text] of Object.entries(files || {})) {
      await writeFile(path.join(dir, name), text, 'utf8');
    }
    return dir;
  });
}

test('parseSimpleYaml reads block and flow values used by commitlint configs', () => {
  const parsed = parseSimpleYaml([
    "extends:",
    "  - '@commitlint/config-conventional'",
    "rules:",
    "  type-enum:",
    "    - 2",
    "    - always",
    "    - [feat, fix]",
    "  header-max-length: [2, always, 72]",
    "  scope-enum:",
    "    - 1",
    "    - always",
    "    - [api, ui]"
  ].join('\n'));
  assert.deepEqual(parsed.extends, ['@commitlint/config-conventional']);
  assert.deepEqual(parsed.rules['type-enum'], [2, 'always', ['feat', 'fix']]);
  assert.deepEqual(parsed.rules['header-max-length'], [2, 'always', 72]);
  assert.deepEqual(parsed.rules['scope-enum'], [1, 'always', ['api', 'ui']]);
});

test('conventional preset expands to the supported static rules', () => {
  const resolved = resolveCommitlintConfig({ extends: ['@commitlint/config-conventional'] });
  assert.deepEqual(resolved.warnings, []);
  assert.deepEqual(resolved.rules['type-enum'][2].includes('feat'), true);
  assert.deepEqual(resolved.rules['type-enum'][2].includes('build'), true);
  assert.equal(resolved.rules['header-max-length'][2], 100);
  assert.equal(resolved.rules['subject-full-stop'][2], '.');
  assert.equal(resolved.rules['body-leading-blank'][0], 1);
});

test('unknown extends are ignored and reported; local rules override the preset', () => {
  const resolved = resolveCommitlintConfig({
    extends: ['@acme/unknown-config', '@commitlint/config-conventional'],
    rules: { 'type-enum': [2, 'always', ['feat']], 'header-max-length': [1, 'always', 50] }
  });
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /@acme\/unknown-config/);
  assert.deepEqual(resolved.rules['type-enum'], [2, 'always', ['feat']]);
  assert.equal(resolved.rules['header-max-length'][0], 1);
});

test('loadCommitlintConfig reads .commitlintrc JSON, YAML and package.json commitlint', async () => {
  const jsonDir = await tempProject({ '.commitlintrc': '{"rules":{"type-enum":[2,"always",["feat"]]}}' });
  try {
    const loaded = await loadCommitlintConfig(jsonDir);
    assert.equal(loaded.status, 'found');
    assert.equal(loaded.config.rules['type-enum'][2][0], 'feat');
  } finally { await rm(jsonDir, { recursive: true, force: true }); }

  const yamlDir = await tempProject({
    '.commitlintrc.yaml': [
      'extends:',
      '  - "@commitlint/config-conventional"',
      'rules:',
      '  subject-max-length: [2, always, 50]'
    ].join('\n')
  });
  try {
    const loaded = await loadCommitlintConfig(yamlDir);
    assert.equal(loaded.status, 'found');
    assert.equal(loaded.config.rules['subject-max-length'][2], 50);
    const setup = await buildValidationSetup(yamlDir, {});
    assert.equal(setup.source, 'commitlint');
    assert.equal(validateCommitMessage('feat: ' + 'a'.repeat(60), setup.rules).errorCount >= 1, true);
  } finally { await rm(yamlDir, { recursive: true, force: true }); }

  const pkgDir = await tempProject({ 'package.json': JSON.stringify({ commitlint: { rules: { 'type-enum': [2, 'always', ['feat']] } } }) });
  try {
    const loaded = await loadCommitlintConfig(pkgDir);
    assert.equal(loaded.status, 'found');
    assert.match(loaded.path, /package\.json$/);
    assert.deepEqual(loaded.config.rules['type-enum'][2], ['feat']);
  } finally { await rm(pkgDir, { recursive: true, force: true }); }
});

test('no commitlint config falls back to commitTypes warnings only', async () => {
  const dir = await tempProject({});
  try {
    const setup = await buildValidationSetup(dir, { commitTypes: 'feat, fix' });
    assert.equal(setup.source, 'fallback');
    assert.deepEqual(setup.typeEnum, ['feat', 'fix']);
    assert.deepEqual(setup.warnings, []);
    const result = validateCommitMessage('chore: x.', setup.rules);
    assert.ok(result.issues.some((i) => i.rule === 'type-enum' && i.severity === 'warning'));
    assert.ok(result.issues.some((i) => i.rule === 'subject-full-stop' && i.severity === 'warning'));
    assert.equal(result.errorCount, 0);
    assert.equal(result.valid, true);
    assert.equal(validateCommitMessage('feat: ' + 'a'.repeat(73), setup.rules).issues.some((i) => i.rule === 'subject-max-length'), true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid commitlint config falls back to plugin settings with a warning', async () => {
  const dir = await tempProject({ '.commitlintrc.json': '{ not json' });
  try {
    const setup = await buildValidationSetup(dir, { commitTypes: 'feat' });
    assert.equal(setup.source, 'fallback');
    assert.equal(setup.warnings.length, 1);
    assert.match(setup.warnings[0], /Invalid commitlint config/);
    assert.deepEqual(setup.typeEnum, ['feat']);
    assert.ok(validateCommitMessage('chore: x', setup.rules).issues.some((i) => i.rule === 'type-enum'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rule levels: 0 disables, 1 warns, 2 errors; +/- string levels normalize', () => {
  const message = 'chore: x';
  assert.equal(validateCommitMessage(message, { 'type-enum': [0, 'always', ['feat']] }).issueCount, 0);
  const warn = validateCommitMessage(message, { 'type-enum': [1, 'always', ['feat']] });
  assert.equal(warn.warningCount, 1);
  assert.equal(warn.errorCount, 0);
  const err = validateCommitMessage(message, { 'type-enum': [2, 'always', ['feat']] });
  assert.equal(err.errorCount, 1);
  assert.equal(err.valid, false);
  const stringLevels = validateCommitMessage(message, { 'type-enum': ['error', 'always', ['feat']] });
  assert.equal(stringLevels.errorCount, 1);
  assert.equal(validateCommitMessage(message, { 'type-enum': ['off', 'always', ['feat']] }).issueCount, 0);
});

test('type-enum, scope-enum, empty and length rules', () => {
  assert.equal(validateCommitMessage('chore: x', { 'type-enum': [2, 'always', ['feat']] }).issues[0].rule, 'type-enum');
  assert.equal(validateCommitMessage('feat(x): y', { 'scope-enum': [2, 'always', ['api']] }).issues.length, 1);
  assert.equal(validateCommitMessage('feat: y', { 'scope-enum': [2, 'always', ['api']] }).issues.length, 0);
  assert.equal(validateCommitMessage('feat(api,web): y', { 'scope-enum': [2, 'always', ['api']] }).issues.length, 1);
  assert.equal(validateCommitMessage('feat: y', { 'type-empty': [2, 'never'] }).issueCount, 0);
  assert.equal(validateCommitMessage(': y', { 'type-empty': [2, 'never'] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: y', { 'scope-empty': [2, 'never'] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: y', { 'scope-empty': [2, 'always'] }).issueCount, 0);
  assert.equal(validateCommitMessage('feat: ', { 'subject-empty': [2, 'never'] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: ok', { 'subject-empty': [2, 'never'] }).issueCount, 0);
  assert.equal(validateCommitMessage('feat: ok.', { 'subject-full-stop': [2, 'never', '.'] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: ok', { 'subject-full-stop': [2, 'never', '.'] }).issueCount, 0);
  assert.equal(validateCommitMessage('feat: 12345', { 'subject-max-length': [2, 'always', 4] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: ' + 'x'.repeat(30), { 'header-max-length': [2, 'always', 20] }).issueCount, 1);
  assert.equal(validateCommitMessage(' feat: x', { 'header-trim': [2, 'always'] }).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x', { 'header-trim': [2, 'always'] }).issueCount, 0);
});

test('body and footer line rules, leading blanks and empty rules', () => {
  const rule = (name, value) => ({ [name]: value });

  assert.equal(validateCommitMessage('feat: x\nbody', rule('body-leading-blank', [2, 'always'])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x\n\nbody', rule('body-leading-blank', [2, 'always'])).issueCount, 0);
  assert.equal(validateCommitMessage('feat: x', rule('body-leading-blank', [2, 'always'])).issueCount, 0);

  assert.equal(validateCommitMessage('feat: x\n\n' + 'a'.repeat(30), rule('body-max-line-length', [2, 'always', 10])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x\n\nshort', rule('body-max-line-length', [2, 'always', 10])).issueCount, 0);

  assert.equal(validateCommitMessage('feat: x\n\nbody\n\nBREAKING CHANGE: y', rule('footer-leading-blank', [2, 'always'])).issueCount, 0);
  assert.equal(validateCommitMessage('feat: x\n\nbody\nBREAKING CHANGE: y', rule('footer-leading-blank', [2, 'always'])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x', rule('footer-leading-blank', [2, 'always'])).issueCount, 0);

  assert.equal(validateCommitMessage('feat: x\n\nbody\n\nBREAKING CHANGE: ' + 'z'.repeat(100), rule('footer-max-line-length', [2, 'always', 20])).issueCount, 1);

  assert.equal(validateCommitMessage('feat: x\n\nbody', rule('body-empty', [2, 'always'])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x', rule('body-empty', [2, 'always'])).issueCount, 0);
  assert.equal(validateCommitMessage('feat: x', rule('body-empty', [2, 'never'])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x\n\nbody\n\nRefs: #1', rule('footer-empty', [2, 'always'])).issueCount, 1);
  assert.equal(validateCommitMessage('feat: x', rule('footer-empty', [2, 'never'])).issueCount, 1);
});

test('parseCommitMessage reads a conventional header, scope, breaking bang and footer', () => {
  const parsed = parseCommitMessage('feat(ui)!: add thing\n\nwhy\n\nBREAKING CHANGE: gone\nRefs: #12');
  assert.equal(parsed.type, 'feat');
  assert.equal(parsed.scope, 'ui');
  assert.equal(parsed.subject, 'add thing');
  assert.equal(parsed.breaking, true);
  assert.equal(parsed.body, 'why');
  assert.match(parsed.footer, /^BREAKING CHANGE: gone/);
  assert.equal(parsed.bodyLeadingBlank, true);
  assert.equal(parsed.footerLeadingBlank, true);
});

test('composeCommitMessage builds bang, body, breaking footer and issue footer', () => {
  const message = composeCommitMessage({
    type: 'feat', scope: 'ui', subject: 'add thing', body: 'why it matters',
    breaking: true, breakingDescription: 'old API removed', issue: 'PROJ-123'
  });
  assert.equal(message, 'feat(ui)!: add thing\n\nwhy it matters\n\nBREAKING CHANGE: old API removed\nRefs: PROJ-123');
  assert.equal(composeCommitMessage({ type: 'fix', subject: 'x' }), 'fix: x');
  assert.equal(composeCommitMessage({ type: 'fix', scope: 'API', subject: 'x', issue: '#7' }), 'fix(API): x\n\nRefs: #7');
  assert.ok(composeWarnings({ type: 'feat', subject: 'x', breaking: true, breakingDescription: '' }).some((w) => /breaking/i.test(w)));
  assert.deepEqual(composeWarnings({ type: 'feat', subject: 'x' }), []);
  assert.ok(composeWarnings({ type: '', subject: '' }).length >= 2);
});

test('extractIssueKey accepts PROJ-123 and #123, from branch before subjects', () => {
  assert.equal(extractIssueKey('feature/proj-7-x', []), 'PROJ-7');
  assert.equal(extractIssueKey('feature/#123-add', []), '#123');
  assert.equal(extractIssueKey('main', ['fix(api): handle PROJ-123']), 'PROJ-123');
  assert.equal(extractIssueKey('main', ['fix: prevent utf-8 regression']), null);
  assert.equal(extractIssueKey('', []), null);
});

test('scope candidates come from scope-enum when present, else dirs and recent subjects', () => {
  const fromEnum = collectScopeCandidates(['feat', 'fix'], ['src/a.js'], ['fix(api): x']);
  assert.equal(fromEnum.restricted, true);
  assert.deepEqual(fromEnum.candidates, ['feat', 'fix']);

  const fromRepo = collectScopeCandidates(null, ['src/a.js', 'docs/b.md', 'root.md'], ['feat(api): x', 'fix(ui,api): y']);
  assert.equal(fromRepo.restricted, false);
  assert.deepEqual(fromRepo.candidates, ['api', 'docs', 'src', 'ui']);
});

test('budgetDiff keeps the budget, preserves every file and allocates fairly', () => {
  const mk = (name, ch, n) => 'diff --git a/' + name + ' b/' + name + '\nindex 1..2\n' + ch.repeat(n);
  const diff = [mk('a.ts', 'a', 500), mk('b.ts', 'b', 500), mk('c.ts', 'c', 500)].join('\n');
  const result = budgetDiff(diff, 600);
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 600, 'text stays in budget');
  assert.equal(result.text.includes('diff --git a/a.ts'), true);
  assert.equal(result.text.includes('diff --git a/b.ts'), true);
  assert.equal(result.text.includes('diff --git a/c.ts'), true);
  const pieces = result.text.split(/(?=^diff --git )/m);
  assert.equal(pieces.length, 3);
  assert.ok(Math.max(...pieces.map((p) => p.length)) - Math.min(...pieces.map((p) => p.length)) <= 3);

  const mixed = [mk('big1', 'a', 1000), mk('small', 'b', 10), mk('big2', 'c', 1000)].join('\n');
  const r2 = budgetDiff(mixed, 600);
  assert.ok(r2.text.length <= 600);
  assert.equal(r2.text.includes('diff --git a/small b/small'), true);
  assert.equal(r2.text.includes('truncated'), true);

  assert.equal(budgetDiff('abc', 10).truncated, false);
  assert.equal(budgetDiff('abc', 10).text, 'abc');
  assert.equal(splitDiffByFile(diff).length, 3);
});

test('URL policy: HTTPS or loopback HTTP only; local presets fill base URLs', () => {
  assert.equal(llmUrlProblem('https://api.openai.com/v1'), null);
  assert.equal(llmUrlProblem('http://127.0.0.1:11434/v1'), null);
  assert.equal(llmUrlProblem('http://localhost:1234/v1'), null);
  assert.equal(llmUrlProblem('http://[::1]:11434/v1'), null);
  assert.notEqual(llmUrlProblem('http://example.com/v1'), null);
  assert.notEqual(llmUrlProblem('http://localhost.evil.test/v1'), null);
  assert.notEqual(llmUrlProblem('file:///etc/passwd'), null);
  assert.notEqual(llmUrlProblem('not a url'), null);

  assert.equal(effectiveBaseUrl({ provider: 'ollama', baseUrl: 'https://api.openai.com/v1' }), LOCAL_PRESETS.ollama);
  assert.equal(effectiveBaseUrl({ provider: 'lm-studio', baseUrl: '' }), LOCAL_PRESETS['lm-studio']);
  assert.equal(effectiveBaseUrl({ provider: 'ollama', baseUrl: 'http://127.0.0.1:9999/v1/' }), 'http://127.0.0.1:9999/v1');
});

test('Ollama uses the OpenAI-compatible client without an API key', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'feat: hi' } }] }) };
  };
  const out = await callProvider({ provider: 'ollama', baseUrl: LOCAL_PRESETS.ollama, model: 'qwen' }, '', 'prompt');
  assert.equal(out, 'feat: hi');
  assert.equal(seen.url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen.init.headers.Authorization, undefined);
  await assert.rejects(
    () => callProvider({ provider: 'ollama', baseUrl: 'http://example.com/v1', model: 'qwen' }, '', 'prompt'),
    /HTTPS or loopback HTTP/
  );
});

test('discoverModels calls GET /models and returns sorted ids', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let seenUrl = '';
  globalThis.fetch = async (url, init) => {
    seenUrl = String(url);
    assert.equal(init.method, 'GET');
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'qwen2.5-coder' }, { id: 'llama3' }] }) };
  };
  const models = await discoverModels({ provider: 'ollama', baseUrl: LOCAL_PRESETS.ollama }, '');
  assert.equal(seenUrl, 'http://127.0.0.1:11434/v1/models');
  assert.deepEqual(models, ['llama3', 'qwen2.5-coder']);
});

test('commit prompt includes allowed types and appends the custom suffix', () => {
  const prompt = buildCommitMessagePrompt({ diff: 'diff --git a/a b/a', files: ['a'], types: ['feat', 'fix'], suffix: 'Write in Chinese.' });
  assert.match(prompt, /Allowed types: feat, fix/);
  assert.match(prompt, /Write in Chinese\./);
  const without = buildCommitMessagePrompt({ diff: 'x', files: [], types: ['feat'], suffix: '  ' });
  assert.equal(/Additional instructions from the user/.test(without), false);
  assert.match(without, /Changed files:\n\(unknown\)/);
});

test('normalizeGeneratedMessage strips a Markdown fence and trims', () => {
  const fence = String.fromCharCode(96).repeat(3);
  assert.equal(normalizeGeneratedMessage(fence + 'text\nfeat: x\n' + fence), 'feat: x');
  assert.equal(normalizeGeneratedMessage('  feat: x\n\n'), 'feat: x');
});

test('mechanicalFix removes a trailing period and trailing whitespace only', () => {
  const issues = validateCommitMessage('feat: x.', { 'subject-full-stop': [2, 'never', '.'] }).issues;
  const fixed = mechanicalFix('feat: x.', issues);
  assert.equal(fixed.message, 'feat: x');
  assert.ok(fixed.applied.includes('subject-full-stop'));

  const trimmed = mechanicalFix('feat: x   ', validateCommitMessage('feat: x   ', { 'header-trim': [2, 'always'] }).issues);
  assert.equal(trimmed.message, 'feat: x');

  const clean = mechanicalFix('feat: x', []);
  assert.equal(clean.message, 'feat: x');
  assert.deepEqual(clean.applied, []);
});

test('normalizeCommitTypes accepts comma strings, arrays and falls back to built-ins', () => {
  assert.deepEqual(normalizeCommitTypes('feat, fix, feat'), ['feat', 'fix']);
  assert.deepEqual(normalizeCommitTypes(['feat', '']), ['feat']);
  assert.deepEqual(normalizeCommitTypes(''), DEFAULT_COMMIT_TYPES);
  assert.deepEqual(normalizeCommitTypes(undefined), DEFAULT_COMMIT_TYPES);
});

test('normalizeCommitlintRules ignores unsupported rules and disabled entries', () => {
  const normalized = normalizeCommitlintRules({
    'type-enum': [2, 'always', ['feat']],
    'subject-case': [2, 'never', ['upper-case']],
    'scope-enum': [0, 'always', ['api']]
  });
  assert.deepEqual(Object.keys(normalized), ['type-enum']);
  assert.equal(normalized['type-enum'].level, 2);
  assert.equal(normalized['type-enum'].condition, 'always');
});

test('fallbackRules shape is warning-level and uses commit types', () => {
  const rules = fallbackRules('feat, fix');
  assert.deepEqual(rules['type-enum'][2], ['feat', 'fix']);
  assert.equal(rules['type-enum'][0], 1);
  assert.equal(rules['subject-full-stop'][0], 1);
  assert.equal(validateCommitMessage('feat: ok', rules).issueCount, 0);
});

test('package.json commitlint wins over .commitlintrc like commitlint search order', async () => {
  const dir = await tempProject({
    'package.json': JSON.stringify({ commitlint: { rules: { 'type-enum': [2, 'always', ['feat']] } } }),
    '.commitlintrc': JSON.stringify({ rules: { 'type-enum': [2, 'always', ['chore']] } })
  });
  try {
    const loaded = await loadCommitlintConfig(dir);
    assert.equal(loaded.status, 'found');
    assert.match(loaded.path, /package\.json$/);
    assert.deepEqual(loaded.config.rules['type-enum'][2], ['feat']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
