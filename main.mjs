import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

async function git(cwd, args) {
  try {
    const { stdout } = await execFileP('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 });
    return String(stdout || '').trim();
  } catch (error) {
    const detail = String((error && (error.stderr || error.message)) || error).trim();
    throw new Error('git ' + args.join(' ') + ': ' + detail);
  }
}

function lines(value) { return String(value || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean); }
function validRef(value, branch) {
  const s = String(value || '').trim();
  if (!s || s.length > 240 || /[~^:?*\[\]\s]/.test(s) || s.includes('..') || s.includes('//') || s.includes('@{') || s.includes('\\')) return false;
  if (s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.')) return false;
  if (s.endsWith('.lock')) return false;
  if (branch && s === '@') return false;
  return true;
}

async function settings(orca) {
  const result = await orca.host.call('settings.get', {});
  return (result && result.settings) || {};
}

async function workspace(orca) {
  const ctx = await orca.host.call('workspace.readContext', {});
  if (!ctx || !ctx.workspaceId) throw new Error('No Orca workspace is focused.');
  const listed = await orca.host.call('workspace.list', {});
  const ws = (listed.workspaces || []).find((w) => w.id === ctx.workspaceId);
  if (!ws) throw new Error('Focused workspace was not found.');
  if (ws.hostId && ws.hostId !== 'local') throw new Error('This initial Orca plugin supports local workspaces only.');
  return { path: ws.path, branch: ctx.branch || ws.branch || '', workspaceId: ctx.workspaceId };
}

async function apiKey(orca) {
  const result = await orca.host.call('secrets.get', { key: 'apiKey' });
  return result && result.value;
}

async function callProvider(cfg, key, prompt) {
  const provider = cfg.provider || 'openai-compatible';
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  const model = cfg.model || '';
  if (!key) throw new Error('Set the API key in the Commit Helper panel first.');
  if (provider === 'openai-compatible') {
    const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify({ model, max_tokens: 4096, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String(data.choices?.[0]?.message?.content || '');
  }
  if (provider === 'anthropic') {
    const res = await fetch(base + '/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String((data.content || []).map((p) => p.text || '').join(''));
  }
  if (provider === 'gemini') {
    const url = base + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 4096 } }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String((data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''));
  }
  throw new Error('Unsupported Orca provider: ' + provider);
}

function parseJson(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith('\x60\x60\x60')) {
    text = text.replace(/^\x60\x60\x60[^\n]*\n?/, '');
    const end = text.lastIndexOf('\x60\x60\x60');
    if (end >= 0) text = text.slice(0, end);
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  try { return JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text); } catch (_) { return null; }
}

function branchPrompt(message, diff, examples, branches) {
  return ['You are naming the Git branch for the current change set.',
    'Follow the user branch-name examples freely; do not enforce SemVer or a fixed prefix.',
    ...examples.slice(0, 10).map((x) => '- ' + x), '', 'Recent local branches:',
    ...branches.slice(0, 60).map((x) => '- ' + x), '', 'Commit message:', String(message || '').slice(0, 4000),
    '', 'Code change diff:', String(diff || '').slice(0, 12000), '',
    'Return STRICT JSON only: {"branchName":"...","reason":"..."}'].join('\n');
}

function tagPrompt(message, diff, branchName, tagRules, tags) {
  return ['You are creating an annotated Git tag name and its message.',
    'User tag examples/rules (verbatim):', String(tagRules || '').slice(0, 4000), '',
    'Existing tags:', ...tags.slice(0, 80).map((x) => '- ' + x), '',
    'Branch: ' + branchName,
    'Commit message:', String(message || '').slice(0, 4000), '',
    'Code change diff:', String(diff || '').slice(0, 12000), '',
    'Return STRICT JSON only: {"tagName":"...","tagMessage":"..."}'].join('\n');
}

export default async function activate(orca) {
  orca.panels.handle('context', async () => {
    const ws = await workspace(orca);
    const branches = lines(await git(ws.path, ['branch', '--format=%(refname:short)']));
    const tags = lines(await git(ws.path, ['tag', '--sort=-creatordate'])).slice(0, 120);
    const remotes = lines(await git(ws.path, ['remote']));
    return { ...ws, branches, tags, remote: remotes.includes('origin') ? 'origin' : (remotes[0] || ''), hasKey: !!(await apiKey(orca)) };
  });

  orca.panels.handle('saveKey', async ({ key }) => {
    if (!key || !String(key).trim()) throw new Error('API key is empty.');
    await orca.host.call('secrets.set', { key: 'apiKey', value: String(key).trim() });
    return { ok: true };
  });

  orca.panels.handle('suggest', async ({ message, apiKey: inputKey }) => {
    const ws = await workspace(orca);
    if (inputKey && String(inputKey).trim()) await orca.host.call('secrets.set', { key: 'apiKey', value: String(inputKey).trim() });
    const cfg = await settings(orca);
    const key = await apiKey(orca);
    const staged = !!cfg.stagedOnly;
    const diff = await git(ws.path, ['diff', staged ? '--cached' : 'HEAD', '--no-color']).catch(() => '');
    const branches = lines(await git(ws.path, ['branch', '--format=%(refname:short)']));
    const tags = lines(await git(ws.path, ['tag', '--sort=-creatordate'])).slice(0, 120);
    const rawBranch = await callProvider(cfg, key, branchPrompt(message, diff, lines(cfg.branchExamples || ''), branches));
    const branchName = String(parseJson(rawBranch)?.branchName || '').trim();
    const rawTag = await callProvider(cfg, key, tagPrompt(message, diff, branchName, cfg.tagRules || '', tags));
    const tag = parseJson(rawTag) || {};
    return { branchName, tagName: String(tag.tagName || '').trim(), tagMessage: String(tag.tagMessage || '').trim(), branches, tags };
  });

  orca.panels.handle('execute', async (opts) => {
    const ws = await workspace(orca);
    const cfg = await settings(orca);
    const branch = String(opts.branchName || '').trim();
    const message = String(opts.commitMessage || '').trim();
    if (!validRef(branch, true)) throw new Error('Invalid branch name.');
    if (lines(await git(ws.path, ['branch', '--format=%(refname:short)'])).includes(branch)) throw new Error('Branch already exists.');
    if (!opts.commit && !opts.push && !opts.tag) throw new Error('Select at least one of commit / push / tag.');
    if (opts.commit && !message) throw new Error('Commit message is required.');
    if (opts.tag && !validRef(opts.tagName, false)) throw new Error('Invalid tag name.');
    if (opts.tag && lines(await git(ws.path, ['tag'])).includes(String(opts.tagName || '').trim())) throw new Error('Tag already exists.');
    const remotes = lines(await git(ws.path, ['remote']));
    const remote = String(opts.remote || (remotes.includes('origin') ? 'origin' : remotes[0] || ''));
    if ((opts.push || opts.tag) && !remote) throw new Error('No Git remote configured.');
    if (opts.mergeTarget && (!opts.tag || !opts.push)) throw new Error('Merge target needs tag and push.');
    await git(ws.path, ['checkout', '-b', branch]);
    const done = ['branch ' + branch];
    if (opts.commit) {
      if (cfg.stagedOnly) await git(ws.path, ['commit', '-m', message]);
      else { await git(ws.path, ['add', '-A']); await git(ws.path, ['commit', '-m', message]); }
      done.push('commit');
    }
    if (opts.push) { await git(ws.path, ['push', '-u', remote, branch]); done.push('push'); }
    if (opts.tag) {
      if (opts.mergeTarget) {
        await git(ws.path, ['checkout', opts.mergeTarget]);
        try { await git(ws.path, ['merge', '--no-ff', branch]); }
        catch (e) { try { await git(ws.path, ['merge', '--abort']); } catch (_) {} throw new Error('Merge aborted: ' + e.message); }
        await git(ws.path, ['push', '-u', remote, opts.mergeTarget]);
        done.push('merge');
      }
      await git(ws.path, ['tag', '-a', String(opts.tagName).trim(), '-m', String(opts.tagMessage || message)]);
      await git(ws.path, ['push', remote, 'refs/tags/' + String(opts.tagName).trim()]);
      done.push('tag');
    }
    await orca.host.call('notifications.show', { title: 'Commit Helper', body: done.join(' -> ') });
    return { ok: true, completed: done };
  });
}
