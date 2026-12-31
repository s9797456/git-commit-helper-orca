import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const execFileP = promisify(execFile);

export const DEFAULT_COMMIT_TYPES = [
  'feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'
];
export const LOCAL_PRESETS = {
  ollama: 'http://127.0.0.1:11434/v1',
  'lm-studio': 'http://127.0.0.1:1234/v1'
};
export const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';
export const DEFAULT_DIFF_BUDGET = 12000;

const COMMITLINT_CONFIG_FILES = [
  { file: '.commitlintrc', format: 'json' },
  { file: '.commitlintrc.json', format: 'json' },
  { file: '.commitlintrc.yaml', format: 'yaml' },
  { file: '.commitlintrc.yml', format: 'yaml' }
];

// The subset of @commitlint/config-conventional that this static validator implements.
// Rules outside SUPPORTED_RULES (subject-case, type-case, ...) are not evaluated.
const CONVENTIONAL_RULES = {
  'body-leading-blank': [1, 'always'],
  'body-max-line-length': [2, 'always', 100],
  'footer-leading-blank': [1, 'always'],
  'footer-max-line-length': [2, 'always', 100],
  'header-max-length': [2, 'always', 100],
  'header-trim': [2, 'always'],
  'subject-empty': [2, 'never'],
  'subject-full-stop': [2, 'never', '.'],
  'type-empty': [2, 'never'],
  'type-enum': [2, 'always', [
    'build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test'
  ]]
};

export const SUPPORTED_RULES = new Set([
  'type-enum', 'scope-enum', 'type-empty', 'scope-empty', 'subject-empty',
  'subject-full-stop', 'subject-max-length', 'header-max-length', 'header-trim',
  'body-leading-blank', 'body-max-line-length', 'footer-leading-blank',
  'footer-max-line-length', 'body-empty', 'footer-empty'
]);

// ---------------------------------------------------------------------------
// git + host helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// YAML: a small, dependency-free parser for commitlint configs
// ---------------------------------------------------------------------------

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") { if (line[i + 1] === "'") i++; else quote = null; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function yamlUnquote(s) {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t); } catch (_) { return t.slice(1, -1); }
  }
  return t;
}

function splitYamlFlow(text) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") { if (text[i + 1] === "'") { cur += text[++i]; } else quote = null; }
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\') { cur += text[++i] || ''; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{') { depth++; cur += ch; continue; }
    if (ch === ']' || ch === '}') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((x) => x.trim()).filter((x) => x.length > 0);
}

function parseYamlScalar(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.startsWith('[') && s.endsWith(']')) return splitYamlFlow(s.slice(1, -1)).map(parseYamlScalar);
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const part of splitYamlFlow(s.slice(1, -1))) {
      const idx = part.indexOf(':');
      if (idx < 0) continue;
      obj[yamlUnquote(part.slice(0, idx))] = parseYamlScalar(part.slice(idx + 1));
    }
    return obj;
  }
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return yamlUnquote(s);
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  return s;
}

function splitYamlKey(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') i++; else if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      return [yamlUnquote(text.slice(0, i)), text.slice(i + 1).trim()];
    }
  }
  return null;
}

/** Parses the block maps / block sequences / flow sequences commitlint configs use. */
export function parseSimpleYaml(text) {
  const rows = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const tokens = [];
  rows.forEach((line, index) => {
    if (/^\s*(#.*)?$/.test(line)) return;
    if (/^\s*(---|\.\.\.)\s*$/.test(line)) return;
    const indentText = (line.match(/^[ \t]*/) || [''])[0];
    if (indentText.includes('\t')) throw new Error('Tabs are not allowed in YAML indentation (line ' + (index + 1) + ').');
    const content = stripYamlComment(line.slice(indentText.length)).trim();
    if (!content) return;
    tokens.push({ indent: indentText.length, text: content, line: index + 1 });
  });
  if (!tokens.length) return {};

  let pos = 0;

  function parseMapping(indent) {
    const out = {};
    while (pos < tokens.length && tokens[pos].indent === indent && !(tokens[pos].text === '-' || tokens[pos].text.startsWith('- '))) {
      const token = tokens[pos];
      const kv = splitYamlKey(token.text);
      if (!kv) throw new Error('Unsupported YAML line ' + token.line + '.');
      pos++;
      if (kv[1] !== '') out[kv[0]] = parseYamlScalar(kv[1]);
      else if (pos < tokens.length && tokens[pos].indent > indent) out[kv[0]] = parseBlock(tokens[pos].indent);
      else out[kv[0]] = null;
    }
    return out;
  }

  function parseSequence(indent) {
    const out = [];
    while (pos < tokens.length && tokens[pos].indent === indent && (tokens[pos].text === '-' || tokens[pos].text.startsWith('- '))) {
      const token = tokens[pos];
      const rest = token.text === '-' ? '' : token.text.slice(2).trim();
      pos++;
      if (!rest) {
        if (pos < tokens.length && tokens[pos].indent > indent) out.push(parseBlock(tokens[pos].indent));
        else out.push(null);
      } else {
        out.push(parseYamlScalar(rest));
      }
    }
    return out;
  }

  function parseBlock(indent) {
    if (pos >= tokens.length) return null;
    if (tokens[pos].text === '-' || tokens[pos].text.startsWith('- ')) return parseSequence(indent);
    return parseMapping(indent);
  }

  const root = parseBlock(tokens[0].indent);
  if (pos < tokens.length) throw new Error('Unsupported YAML structure at line ' + tokens[pos].line + '.');
  return root;
}

// ---------------------------------------------------------------------------
// Commitlint config loading + rule evaluation (static only, no JS/TS config)
// ---------------------------------------------------------------------------

function parseConfigText(text, format, sourceName) {
  let config;
  try {
    config = format === 'yaml' ? parseSimpleYaml(text) : JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message || error), path: sourceName };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { status: 'invalid', error: 'config must be an object', path: sourceName };
  }
  return { status: 'found', path: sourceName, config };
}

/** Reads the supported static commitlint config locations in commitlint's search order. */
export async function loadCommitlintConfig(root) {
  // commitlint's cosmiconfig search places start with package.json → "commitlint".
  const pkgPath = path.join(root, 'package.json');
  let pkgText = null;
  try { pkgText = await readFile(pkgPath, 'utf8'); } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
      return { status: 'invalid', path: pkgPath, error: String(error.message || error) };
    }
  }
  if (pkgText != null) {
    try {
      const pkg = JSON.parse(pkgText.replace(/^\uFEFF/, ''));
      if (pkg && typeof pkg === 'object' && Object.prototype.hasOwnProperty.call(pkg, 'commitlint')) {
        const config = pkg.commitlint;
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          return { status: 'invalid', path: pkgPath, error: 'package.json "commitlint" must be an object' };
        }
        return { status: 'found', path: pkgPath, config };
      }
    } catch (_) {
      // Not a usable package.json; keep searching the dedicated commitlint files.
    }
  }
  for (const { file, format } of COMMITLINT_CONFIG_FILES) {
    const full = path.join(root, file);
    let text;
    try { text = await readFile(full, 'utf8'); } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
      return { status: 'invalid', path: full, error: String(error.message || error) };
    }
    return parseConfigText(text, format, full);
  }
  return { status: 'none' };
}

export function normalizeCommitTypes(value) {
  let list;
  if (Array.isArray(value)) list = value;
  else list = String(value == null ? '' : value).split(/[\n,]+/);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out.length ? out : DEFAULT_COMMIT_TYPES.slice();
}

/** Maps one commitlint rule entry to {level, condition, value}; returns null when disabled or unsupported. */
function normalizeRuleEntry(name, entry) {
  let level = 0;
  let condition = 'always';
  let value;
  if (Array.isArray(entry)) {
    level = normalizeRuleLevel(entry[0]);
    condition = typeof entry[1] === 'string' ? entry[1].trim().toLowerCase() : 'always';
    value = entry[2];
  } else if (typeof entry === 'number' || typeof entry === 'string') {
    level = normalizeRuleLevel(entry);
  } else {
    return null;
  }
  if (!level) return null;
  return { name, level, condition: condition || 'always', value };
}

function normalizeRuleLevel(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 2) return 2;
    if (value > 0) return 1;
    return 0;
  }
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (t === '2' || t === 'error') return 2;
    if (t === '1' || t === 'warn' || t === 'warning') return 1;
  }
  return 0;
}

export function normalizeCommitlintRules(rules) {
  const out = {};
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return out;
  for (const [name, entry] of Object.entries(rules)) {
    if (!SUPPORTED_RULES.has(name)) continue;
    const normalized = normalizeRuleEntry(name, entry);
    if (normalized) out[name] = normalized;
  }
  return out;
}

/** Expands the built-in @commitlint/config-conventional preset and merges local rules over it. */
export function resolveCommitlintConfig(config) {
  const warnings = [];
  const merged = {};
  const extendsValue = config && config.extends;
  const extendsList = Array.isArray(extendsValue) ? extendsValue : (extendsValue == null ? [] : [extendsValue]);
  for (const item of extendsList) {
    const text = String(item == null ? '' : item);
    if (text === '@commitlint/config-conventional' || text.startsWith('@commitlint/config-conventional/')) {
      Object.assign(merged, CONVENTIONAL_RULES);
    } else {
      warnings.push('Unknown commitlint extends "' + text + '" was ignored (only @commitlint/config-conventional is built in).');
    }
  }
  const localRules = config && config.rules;
  if (localRules != null) {
    if (typeof localRules !== 'object' || Array.isArray(localRules)) {
      warnings.push('commitlint "rules" must be an object; it was ignored.');
    } else {
      for (const [name, entry] of Object.entries(localRules)) {
        if (SUPPORTED_RULES.has(name)) merged[name] = entry;
      }
    }
  }
  return { rules: merged, warnings };
}

export function fallbackRules(commitTypes) {
  return {
    'type-enum': [1, 'always', normalizeCommitTypes(commitTypes)],
    'subject-empty': [1, 'never'],
    'subject-max-length': [1, 'always', 72],
    'subject-full-stop': [1, 'never', '.'],
    'body-max-line-length': [1, 'always', 100]
  };
}

function enumValuesFromRules(rules, name) {
  const entry = rules && rules[name];
  if (!entry) return null;
  const list = Array.isArray(entry) ? entry[2] : (entry.value != null ? entry.value : null);
  if (!Array.isArray(list) || !list.length) return null;
  const level = Array.isArray(entry) ? normalizeRuleLevel(entry[0]) : entry.level;
  if (!level) return null;
  return list.map(String);
}

/**
 * Loads commitlint config and produces the effective rule set.
 * Invalid config falls back to plugin settings (commitTypes) with a warning.
 */
export async function buildValidationSetup(root, cfg) {
  const commitTypes = normalizeCommitTypes(cfg && cfg.commitTypes);
  const loaded = await loadCommitlintConfig(root);
  const warnings = [];
  let source = 'fallback';
  let configPath = null;
  let rawRules;

  if (loaded.status === 'found') {
    source = 'commitlint';
    configPath = loaded.path;
    const resolved = resolveCommitlintConfig(loaded.config);
    warnings.push(...resolved.warnings);
    rawRules = resolved.rules;
  } else if (loaded.status === 'invalid') {
    warnings.push('Invalid commitlint config at ' + loaded.path + ': ' + loaded.error + '. Falling back to plugin settings.');
    rawRules = fallbackRules(commitTypes);
  } else {
    rawRules = fallbackRules(commitTypes);
  }

  const typeEnum = enumValuesFromRules(rawRules, 'type-enum') || commitTypes;
  const scopeEnum = enumValuesFromRules(rawRules, 'scope-enum');

  return {
    source,
    configPath,
    warnings,
    rules: rawRules,
    typeEnum,
    scopeEnum,
    blockOnErrors: !!(cfg && cfg.blockOnErrors)
  };
}

// ---------------------------------------------------------------------------
// Commit message parsing + validation
// ---------------------------------------------------------------------------

const HEADER_PATTERN = /^(\w*)(?:\((.*)\))?(!)?: (.*)$/;
const TRAILER_PATTERN = /^(?:BREAKING[ -]CHANGE|[A-Za-z][A-Za-z0-9-]*(?: [A-Za-z0-9-]+)*)(?::[ \t]|\s+#)/;
const NOTE_PATTERN = /^BREAKING[ -]CHANGE:/;
const REFERENCE_PATTERN = /^(?:Close[sd]?|Fix(?:e[sd])?|Resolve[sd]?|Refs?|References?|See also|Issue)\b[: ]/i;

export function parseCommitMessage(message) {
  const text = String(message == null ? '' : message).replace(/\r\n?/g, '\n');
  const allLines = text.split('\n');
  const header = allLines[0] || '';
  const rest = allLines.slice(1);
  const match = HEADER_PATTERN.exec(header);
  let type = '';
  let scope = '';
  let subject = '';
  let bang = false;
  if (match) {
    type = match[1] || '';
    scope = match[2] == null ? '' : match[2];
    bang = !!match[3];
    subject = match[4] || '';
  }

  let firstContent = 0;
  while (firstContent < rest.length && rest[firstContent].trim() === '') firstContent++;
  const hasContent = firstContent < rest.length;
  let body = '';
  let footer = '';
  let footerStart = -1;

  if (hasContent) {
    const content = rest.slice(firstContent);
    let footerRelative = -1;
    for (let i = 0; i < content.length; i++) {
      const line = content[i];
      const atBoundary = i === 0 || content[i - 1].trim() === '';
      if (NOTE_PATTERN.test(line) || REFERENCE_PATTERN.test(line) || (atBoundary && TRAILER_PATTERN.test(line))) { footerRelative = i; break; }
    }
    if (footerRelative >= 0) {
      body = content.slice(0, footerRelative).join('\n').replace(/\n+$/, '');
      footer = content.slice(footerRelative).join('\n').replace(/\n+$/, '');
      footerStart = firstContent + footerRelative;
    } else {
      body = content.join('\n').replace(/\n+$/, '');
    }
  }

  const bodyPresent = body.trim().length > 0;
  const footerPresent = footer.trim().length > 0;
  const bodyLeadingBlank = bodyPresent ? firstContent >= 1 : null;
  const footerLeadingBlank = footerPresent ? (footerStart > 0 && rest[footerStart - 1].trim() === '') : null;

  return {
    raw: text,
    header,
    type,
    scope: scope === '' ? undefined : scope,
    subject,
    conventional: !!match,
    breaking: bang || /^BREAKING[ -]CHANGE:/m.test(footer),
    body,
    footer,
    bodyPresent,
    footerPresent,
    bodyLeadingBlank,
    footerLeadingBlank
  };
}

function issue(rule, level, message) {
  return { rule, level, severity: level === 2 ? 'error' : 'warning', message };
}

/**
 * Evaluates the effective rule set. Level 1 = warning, level 2 = error, 0 (or missing) = off.
 * Returns issues without deciding whether errors block the write (that is the setting's job).
 */
export function validateCommitMessage(message, rawRules) {
  const parsed = parseCommitMessage(message);
  const rules = normalizeCommitlintRules(rawRules);
  const issues = [];
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  const hasScope = parsed.scope !== undefined;

  const t = rules['type-enum'];
  if (t) {
    const allowed = list(t.value);
    if (t.condition === 'never') {
      if (allowed.includes(parsed.type)) issues.push(issue('type-enum', t.level, 'type must not be one of [' + allowed.join(', ') + ']'));
    } else if (!allowed.includes(parsed.type)) {
      issues.push(issue('type-enum', t.level, 'type must be one of [' + allowed.join(', ') + '], but found "' + (parsed.type || '(empty)') + '"'));
    }
  }

  const se = rules['scope-enum'];
  if (se && parsed.scope) {
    const allowed = list(se.value);
    const scopes = parsed.scope.split(',').map((x) => x.trim()).filter(Boolean);
    const ok = se.condition === 'never' ? scopes.every((s) => !allowed.includes(s)) : scopes.every((s) => allowed.includes(s));
    if (!ok) {
      issues.push(issue('scope-enum', se.level, 'scope must be one of [' + allowed.join(', ') + ']'));
    }
  }

  const te = rules['type-empty'];
  if (te) {
    if (te.condition === 'never' && !parsed.type) issues.push(issue('type-empty', te.level, 'type may not be empty'));
    if (te.condition === 'always' && parsed.type) issues.push(issue('type-empty', te.level, 'type must be empty'));
  }

  const sce = rules['scope-empty'];
  if (sce) {
    if (sce.condition === 'never' && !hasScope) issues.push(issue('scope-empty', sce.level, 'scope may not be empty'));
    if (sce.condition === 'always' && hasScope) issues.push(issue('scope-empty', sce.level, 'scope must be empty'));
  }

  const sue = rules['subject-empty'];
  if (sue) {
    if (sue.condition === 'never' && !parsed.subject) issues.push(issue('subject-empty', sue.level, 'subject may not be empty'));
    if (sue.condition === 'always' && parsed.subject) issues.push(issue('subject-empty', sue.level, 'subject must be empty'));
  }

  const sfs = rules['subject-full-stop'];
  if (sfs) {
    const stop = sfs.value == null ? '.' : String(sfs.value);
    const has = parsed.subject.endsWith(stop);
    if (sfs.condition === 'never' && has) issues.push(issue('subject-full-stop', sfs.level, 'subject may not end with "' + stop + '"'));
    if (sfs.condition === 'always' && !has) issues.push(issue('subject-full-stop', sfs.level, 'subject must end with "' + stop + '"'));
  }

  const sml = rules['subject-max-length'];
  if (sml && Number.isFinite(Number(sml.value)) && parsed.subject.length > Number(sml.value)) {
    issues.push(issue('subject-max-length', sml.level, 'subject must not be longer than ' + sml.value + ' characters (found ' + parsed.subject.length + ')'));
  }

  const hml = rules['header-max-length'];
  if (hml && Number.isFinite(Number(hml.value)) && parsed.header.length > Number(hml.value)) {
    issues.push(issue('header-max-length', hml.level, 'header must not be longer than ' + hml.value + ' characters (found ' + parsed.header.length + ')'));
  }

  const ht = rules['header-trim'];
  if (ht) {
    const trimmed = parsed.header === parsed.header.trim();
    if (ht.condition === 'never' && trimmed) issues.push(issue('header-trim', ht.level, 'header must have leading or trailing whitespace'));
    if (ht.condition === 'always' && !trimmed) issues.push(issue('header-trim', ht.level, 'header must not have leading or trailing whitespace'));
  }

  const blb = rules['body-leading-blank'];
  if (blb && parsed.bodyPresent) {
    const wanted = blb.condition === 'always';
    if (parsed.bodyLeadingBlank !== wanted) issues.push(issue('body-leading-blank', blb.level, wanted ? 'body must have a leading blank line' : 'body must not have a leading blank line'));
  }

  const bml = rules['body-max-line-length'];
  if (bml && parsed.bodyPresent && Number.isFinite(Number(bml.value))) {
    for (const line of parsed.body.split('\n')) {
      if (line.length > Number(bml.value) && !/^https?:\/\/\S+$/.test(line.trim())) {
        issues.push(issue('body-max-line-length', bml.level, 'body lines must not be longer than ' + bml.value + ' characters (found ' + line.length + ')'));
        break;
      }
    }
  }

  const flb = rules['footer-leading-blank'];
  if (flb && parsed.footerPresent) {
    const wanted = flb.condition === 'always';
    if (parsed.footerLeadingBlank !== wanted) issues.push(issue('footer-leading-blank', flb.level, wanted ? 'footer must have a leading blank line' : 'footer must not have a leading blank line'));
  }

  const fml = rules['footer-max-line-length'];
  if (fml && parsed.footerPresent && Number.isFinite(Number(fml.value))) {
    for (const line of parsed.footer.split('\n')) {
      if (line.length > Number(fml.value) && !/^https?:\/\/\S+$/.test(line.trim())) {
        issues.push(issue('footer-max-line-length', fml.level, 'footer lines must not be longer than ' + fml.value + ' characters (found ' + line.length + ')'));
        break;
      }
    }
  }

  const be = rules['body-empty'];
  if (be) {
    if (be.condition === 'always' && parsed.bodyPresent) issues.push(issue('body-empty', be.level, 'body must be empty'));
    if (be.condition === 'never' && !parsed.bodyPresent) issues.push(issue('body-empty', be.level, 'body may not be empty'));
  }

  const fe = rules['footer-empty'];
  if (fe) {
    if (fe.condition === 'always' && parsed.footerPresent) issues.push(issue('footer-empty', fe.level, 'footer must be empty'));
    if (fe.condition === 'never' && !parsed.footerPresent) issues.push(issue('footer-empty', fe.level, 'footer may not be empty'));
  }

  const errorCount = issues.filter((i) => i.level === 2).length;
  return {
    valid: errorCount === 0,
    errorCount,
    warningCount: issues.length - errorCount,
    issueCount: issues.length,
    issues,
    parsed
  };
}

// ---------------------------------------------------------------------------
// Compose Commit Message helpers
// ---------------------------------------------------------------------------

const STRICT_ISSUE = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]{1,9}-\d+(?![0-9])/g;
const LOOSE_ISSUE = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]{1,9}-\d+(?![0-9])/g;
const ISSUE_BLOCKLIST = new Set([
  'utf', 'iso', 'sha', 'md', 'rfc', 'http', 'https', 'tls', 'ssl', 'ipv',
  'base64', 'ascii', 'unicode', 'node', 'jdk', 'java', 'vue', 'es', 'sha1', 'sha256'
]);

function firstIssueKeyFromText(text) {
  const s = String(text || '');
  const strict = s.match(STRICT_ISSUE);
  if (strict && strict.length) return strict[0].toUpperCase();
  const hash = s.match(/(?:^|[^\w])#(\d{1,12})\b/);
  if (hash) return '#' + hash[1];
  for (const m of s.match(LOOSE_ISSUE) || []) {
    const prefix = m.slice(0, m.indexOf('-')).toLowerCase();
    if (ISSUE_BLOCKLIST.has(prefix)) continue;
    return m.toUpperCase();
  }
  return null;
}

/** Issue prefill: branch name first, then recent subjects. Accepts PROJ-123 and #123. */
export function extractIssueKey(branchName, commitSubjects) {
  if (branchName) {
    const fromBranch = firstIssueKeyFromText(branchName);
    if (fromBranch) return fromBranch;
  }
  for (const subject of commitSubjects || []) {
    const fromSubject = firstIssueKeyFromText(subject);
    if (fromSubject) return fromSubject;
  }
  return null;
}

export function collectScopeCandidates(scopeEnum, changedFiles, subjects) {
  if (Array.isArray(scopeEnum) && scopeEnum.length) {
    return { restricted: true, candidates: Array.from(new Set(scopeEnum.map(String).filter(Boolean))) };
  }
  const found = new Set();
  for (const file of changedFiles || []) {
    const normalized = String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const parts = normalized.split('/');
    if (parts.length > 1 && parts[0]) found.add(parts[0]);
  }
  for (const subject of subjects || []) {
    const m = HEADER_PATTERN.exec(String(subject || ''));
    if (m && m[2]) {
      for (const part of m[2].split(',')) {
        const s = part.trim();
        if (s) found.add(s);
      }
    }
  }
  return { restricted: false, candidates: Array.from(found).sort((a, b) => a.localeCompare(b)) };
}

export function composeCommitMessage(fields) {
  const f = fields || {};
  const type = String(f.type == null ? '' : f.type).trim();
  const scope = String(f.scope == null ? '' : f.scope).trim();
  const subject = String(f.subject == null ? '' : f.subject).trim();
  const body = String(f.body == null ? '' : f.body).trim();
  const breaking = !!f.breaking;
  const breakingDescription = String(f.breakingDescription == null ? '' : f.breakingDescription).trim();
  const issue = String(f.issue == null ? '' : f.issue).trim();

  const header = type + (scope ? '(' + scope + ')' : '') + (breaking ? '!' : '') + ': ' + subject;
  const blocks = [header];
  if (body) blocks.push(body);

  const footerLines = [];
  if (breaking) footerLines.push('BREAKING CHANGE: ' + breakingDescription);
  if (issue) footerLines.push('Refs: ' + issue);
  if (footerLines.length) blocks.push(footerLines.join('\n'));
  return blocks.join('\n\n');
}

export function composeWarnings(fields) {
  const f = fields || {};
  const warnings = [];
  if (!String(f.type == null ? '' : f.type).trim()) warnings.push('Type is required.');
  if (!String(f.subject == null ? '' : f.subject).trim()) warnings.push('Subject is required.');
  if (f.breaking && !String(f.breakingDescription == null ? '' : f.breakingDescription).trim()) {
    warnings.push('Breaking change is checked but its description is empty.');
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Diff budget: fair per-file allocation
// ---------------------------------------------------------------------------

export function splitDiffByFile(diff) {
  const text = String(diff == null ? '' : diff);
  if (!text.trim()) return [];
  let parts = text.split(/(?=^diff --git )/m).filter((p) => p.length > 0);
  if (!parts.length) parts = [text];
  return parts.map((part, index) => {
    const m = part.match(/^diff --git a\/(.+) b\/(.+)$/m);
    let file = m ? m[2].trim() : '';
    if (!file) {
      const plus = part.match(/^\+\+\+ b\/(.+)$/m);
      if (plus) file = plus[1].trim();
    }
    if (!file) file = 'file-' + (index + 1);
    return { file, text: part.replace(/\n+$/, ''), length: part.replace(/\n+$/, '').length };
  });
}

function allocateFair(lengths, available) {
  const allocation = new Array(lengths.length).fill(0);
  const active = lengths.map((len, i) => i).filter((i) => lengths[i] > 0);
  let remaining = Math.max(0, Math.floor(available));
  while (active.length && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share <= 0) break;
    const next = [];
    let consumed = 0;
    for (const i of active) {
      const need = lengths[i] - allocation[i];
      if (need <= share) { allocation[i] = lengths[i]; consumed += need; }
      else next.push(i);
    }
    remaining -= consumed;
    if (next.length === active.length) {
      // Every remaining section is larger than the equal share: hand each the share.
      for (const i of active) allocation[i] += share;
      remaining -= share * active.length;
      break;
    }
    active.length = 0;
    active.push(...next);
  }
  return allocation;
}

/**
 * Fits a git diff into the character budget, giving each file a fair share and
 * redistributing what short files do not use to the remaining files.
 */
export function budgetDiff(diff, budgetChars) {
  const text = String(diff == null ? '' : diff);
  const budget = Math.max(0, Math.floor(Number.isFinite(Number(budgetChars)) ? Number(budgetChars) : DEFAULT_DIFF_BUDGET));
  if (text.length <= budget) return { text, truncated: false, budget, used: text.length, sections: [] };

  const sections = splitDiffByFile(text);
  if (!sections.length || budget === 0) return { text: '', truncated: true, budget, used: 0, sections: [] };

  const markers = '\n… [truncated]';
  const separators = Math.max(0, sections.length - 1);
  const available = Math.max(0, budget - separators);
  // Equal share first, then unused budget from short files is redistributed (water filling).
  const allocation = allocateFair(sections.map((s) => s.length), available);

  const pieces = sections.map((section, i) => {
    const raw = allocation[i] || 0;
    if (raw >= section.length) return section.text;
    if (raw <= markers.length) return '';
    return section.text.slice(0, raw - markers.length) + markers;
  });
  let out = pieces.join('\n');
  if (out.length > budget) out = out.slice(0, budget);
  return { text: out, truncated: true, budget, used: out.length, sections };
}

// ---------------------------------------------------------------------------
// LLM provider config (local presets), URL policy, model discovery
// ---------------------------------------------------------------------------

export function isLocalProvider(provider) {
  return provider === 'ollama' || provider === 'lm-studio';
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Returns a problem description, or null when the URL is allowed (HTTPS, or loopback HTTP). */
export function llmUrlProblem(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch (_) { return 'Invalid base URL.'; }
  if (parsed.protocol === 'https:') {
    if (parsed.username || parsed.password) return 'Base URL must not contain credentials.';
    return null;
  }
  if (parsed.protocol !== 'http:') return 'Only HTTPS or loopback HTTP base URLs are allowed.';
  if (!isLoopbackHost(parsed.hostname)) return 'Only HTTPS or loopback HTTP base URLs are allowed (localhost, 127.0.0.1, ::1).';
  if (parsed.username || parsed.password) return 'Base URL must not contain credentials.';
  return null;
}

export function effectiveBaseUrl(cfg) {
  const provider = String((cfg && cfg.provider) || 'openai-compatible');
  let base = String((cfg && cfg.baseUrl) || '').trim();
  const localDefault = LOCAL_PRESETS[provider];
  if (localDefault && (!base || base.replace(/\/+$/, '') === OPENAI_DEFAULT_BASE)) base = localDefault;
  if (!base) {
    if (provider === 'anthropic') base = 'https://api.anthropic.com';
    else if (provider === 'gemini') base = 'https://generativelanguage.googleapis.com';
    else base = OPENAI_DEFAULT_BASE;
  }
  return base.replace(/\/+$/, '');
}

function cancelledError() {
  const error = new Error('Generation cancelled.');
  error.code = 'cancelled';
  return error;
}

async function fetchChecked(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) throw cancelledError();
    throw error;
  }
}

export async function callProvider(cfg, key, prompt, options = {}) {
  const provider = String(cfg.provider || 'openai-compatible');
  const local = isLocalProvider(provider);
  const base = effectiveBaseUrl(cfg);
  const urlProblem = llmUrlProblem(base);
  if (urlProblem) throw new Error(urlProblem);
  const model = String(cfg.model || '').trim();
  if (!model) throw new Error('Set the model in the Commit Helper settings or panel first.');
  if (!local && !key) throw new Error('Set the API key in the Commit Helper panel first.');
  const signal = options.signal;

  if (provider === 'openai-compatible' || local) {
    const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const res = await fetchChecked(url, { method: 'POST', headers, signal, body: JSON.stringify({ model, max_tokens: 4096, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String(data.choices?.[0]?.message?.content || '');
  }
  if (provider === 'anthropic') {
    const res = await fetchChecked(base + '/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal, body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String((data.content || []).map((p) => p.text || '').join(''));
  }
  if (provider === 'gemini') {
    const url = base + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
    const res = await fetchChecked(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 4096 } }) });
    if (!res.ok) throw new Error('LLM HTTP ' + res.status + ': ' + (await res.text()).slice(0, 240));
    const data = await res.json();
    return String((data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''));
  }
  throw new Error('Unsupported Orca provider: ' + provider);
}

function extractModelIds(data) {
  let raw = [];
  if (Array.isArray(data)) raw = data;
  else if (data && Array.isArray(data.data)) raw = data.data.map((x) => (typeof x === 'string' ? x : x && (x.id || x.name)));
  else if (data && Array.isArray(data.models)) raw = data.models.map((x) => (typeof x === 'string' ? x : x && (x.name || x.id || x.model)));
  return Array.from(new Set(raw.map((x) => String(x || '').replace(/^models\//, '').trim()).filter(Boolean))).sort();
}

/** GET /models (or a local equivalent) for connection test + model discovery. */
export async function discoverModels(cfg, key) {
  const provider = String(cfg.provider || 'openai-compatible');
  const base = effectiveBaseUrl(cfg);
  const urlProblem = llmUrlProblem(base);
  if (urlProblem) throw new Error(urlProblem);
  if (!isLocalProvider(provider) && !key) throw new Error('Set the API key in the Commit Helper panel first.');

  const fetchModels = async (url, headers) => {
    const res = await fetchChecked(url, { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('Model discovery HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
    return res.json();
  };

  if (provider === 'anthropic') {
    const data = await fetchModels(base + '/v1/models', { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
    return extractModelIds(data);
  }
  if (provider === 'gemini') {
    const data = await fetchModels(base + '/models?key=' + encodeURIComponent(key), {});
    return extractModelIds(data);
  }
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  const root = base.endsWith('/chat/completions') ? base.slice(0, -'/chat/completions'.length) : base;
  try {
    const data = await fetchModels(root + '/models', headers);
    return extractModelIds(data);
  } catch (error) {
    if (provider === 'ollama') {
      // Ollama's native tag list, when the OpenAI-compatible endpoint is not available.
      try {
        const origin = new URL(base).origin;
        const data = await fetchModels(origin + '/api/tags', {});
        return extractModelIds(data);
      } catch (_) { /* fall through to the original error */ }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function normaliseBudget(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DIFF_BUDGET;
  return Math.max(500, Math.min(200000, n));
}

export function buildCommitMessagePrompt({ diff, files, types, suffix }) {
  const allowedTypes = normalizeCommitTypes(types).join(', ');
  const fileList = (files || []).slice(0, 200).map((f) => '- ' + f).join('\n') || '(unknown)';
  const text = [
    'You write a Git commit message for the change set below.',
    'Return ONLY the commit message text: no Markdown fences, no commentary.',
    '',
    'Rules:',
    '- Use Conventional Commits: type(scope): subject (the scope is optional).',
    '- Allowed types: ' + allowedTypes,
    '- Keep the subject imperative and at most 72 characters, with no trailing period.',
    '- Add an optional body after a blank line; wrap body lines at 100 characters.',
    '- Put issue references and BREAKING CHANGE notes in the footer.',
    '- Never invent changes that are absent from the diff.',
    '',
    'Changed files:',
    fileList,
    '',
    'Diff:',
    String(diff || '')
  ].join('\n');
  const extra = String(suffix || '').trim();
  return extra ? text + '\n\nAdditional instructions from the user:\n' + extra : text;
}

export function normalizeGeneratedMessage(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith('\x60\x60\x60')) text = text.replace(/^\x60\x60\x60[^\n]*\n?/, '');
  const fence = text.lastIndexOf('\x60\x60\x60');
  if (fence >= 0) text = text.slice(0, fence);
  return text.replace(/\r\n?/g, '\n').trim().slice(0, 20000);
}

function branchPrompt(message, diff, examples, branches) {
  return ['You are naming the Git branch for the current change set.',
    'Follow the user branch-name examples freely; do not enforce SemVer or a fixed prefix.',
    ...examples.slice(0, 10).map((x) => '- ' + x), '', 'Recent local branches:',
    ...branches.slice(0, 60).map((x) => '- ' + x), '', 'Commit message:', String(message || '').slice(0, 4000),
    '', 'Code change diff:', String(diff || ''), '',
    'Return STRICT JSON only: {"branchName":"...","reason":"..."}'].join('\n');
}

function tagPrompt(message, diff, branchName, tagRules, tags) {
  return ['You are creating an annotated Git tag name and its message.',
    'User tag examples/rules (verbatim):', String(tagRules || '').slice(0, 4000), '',
    'Existing tags:', ...tags.slice(0, 80).map((x) => '- ' + x), '',
    'Branch: ' + branchName,
    'Commit message:', String(message || '').slice(0, 4000), '',
    'Code change diff:', String(diff || ''), '',
    'Return STRICT JSON only: {"tagName":"...","tagMessage":"..."}'].join('\n');
}

// ---------------------------------------------------------------------------
// Mechanical one-click fixes (only whitespace / trailing period)
// ---------------------------------------------------------------------------

export function mechanicalFix(message, issues) {
  const ruleNames = new Set((issues || []).map((i) => i && i.rule));
  let text = String(message == null ? '' : message).replace(/\r\n?/g, '\n');
  const applied = [];

  const beforeWhitespace = text;
  text = text.replace(/[ \t]+$/gm, '').replace(/^\n+/, '').replace(/\n+$/, '');
  if (text !== beforeWhitespace) applied.push('trim whitespace');

  if (ruleNames.has('header-trim')) {
    const lines = text.split('\n');
    lines[0] = lines[0].trim();
    const next = lines.join('\n');
    if (next !== text) { text = next; applied.push('header-trim'); }
  }

  if (ruleNames.has('subject-full-stop')) {
    const lines = text.split('\n');
    lines[0] = lines[0].replace(/\s*\.\s*$/, '').replace(/[ \t]+$/, '');
    const next = lines.join('\n');
    if (next !== text) { text = next; applied.push('subject-full-stop'); }
  }

  if (ruleNames.has('body-leading-blank') || ruleNames.has('footer-leading-blank')) {
    const lines = text.split('\n');
    if (lines.length > 1 && lines[1].trim() !== '') {
      lines.splice(1, 0, '');
      text = lines.join('\n');
      applied.push('leading blank line');
    } else {
      const parsed = parseCommitMessage(text);
      if (parsed.footerPresent) {
        const idx = text.indexOf('\n' + parsed.footer);
        if (idx > 0) {
          text = text.slice(0, idx + 1) + '\n' + text.slice(idx + 1);
          applied.push('leading blank line');
        }
      }
    }
  }

  const finalText = text.trim();
  if (finalText !== text) { text = finalText; }
  return { message: text, applied: Array.from(new Set(applied)) };
}

// ---------------------------------------------------------------------------
// Worker activation
// ---------------------------------------------------------------------------

export default async function activate(orca) {
  const activeGenerations = new Map();

  function registerGeneration(cancelKey, context) {
    const controller = new AbortController();
    activeGenerations.set(cancelKey, controller);
    const onAbort = () => controller.abort();
    if (context && context.signal) {
      if (context.signal.aborted) controller.abort();
      else context.signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      controller,
      dispose() {
        if (context && context.signal) context.signal.removeEventListener('abort', onAbort);
        activeGenerations.delete(cancelKey);
      }
    };
  }

  async function diffBase(ws, staged) {
    const wantsStaged = !!staged;
    if (wantsStaged) return ['--cached'];
    const hasHead = await git(ws.path, ['rev-parse', '--verify', 'HEAD']).then(() => true).catch(() => false);
    return hasHead ? ['HEAD'] : ['--cached'];
  }

  async function readChangeSet(ws, staged) {
    const base = await diffBase(ws, staged);
    const diff = await git(ws.path, ['diff', ...base, '--no-color']).catch(() => '');
    const nameOnly = await git(ws.path, ['diff', ...base, '--name-only']).catch(() => '');
    return { diff, files: lines(nameOnly) };
  }

  async function readSubjects(ws) {
    return lines(await git(ws.path, ['log', '-n', '100', '--format=%s']).catch(() => ''));
  }

  async function validationPayload(ws, cfg, message) {
    const setup = await buildValidationSetup(ws.path, cfg);
    const validation = validateCommitMessage(message, setup.rules);
    return {
      validation,
      config: {
        source: setup.source,
        path: setup.configPath,
        warnings: setup.warnings
      },
      blockOnErrors: !!cfg.blockOnErrors
    };
  }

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
    const { diff } = await readChangeSet(ws, cfg.stagedOnly);
    const budgeted = budgetDiff(diff, normaliseBudget(cfg.diffBudget));
    const branches = lines(await git(ws.path, ['branch', '--format=%(refname:short)']));
    const tags = lines(await git(ws.path, ['tag', '--sort=-creatordate'])).slice(0, 120);
    const rawBranch = await callProvider(cfg, key, branchPrompt(message, budgeted.text, lines(cfg.branchExamples || ''), branches));
    const branchName = String(parseJson(rawBranch)?.branchName || '').trim();
    const rawTag = await callProvider(cfg, key, tagPrompt(message, budgeted.text, branchName, cfg.tagRules || '', tags));
    const tag = parseJson(rawTag) || {};
    return { branchName, tagName: String(tag.tagName || '').trim(), tagMessage: String(tag.tagMessage || '').trim(), branches, tags, diffTruncated: budgeted.truncated };
  });

  orca.panels.handle('validate', async ({ message }) => {
    const ws = await workspace(orca);
    const cfg = await settings(orca);
    return validationPayload(ws, cfg, message);
  });

  orca.panels.handle('composeContext', async () => {
    const ws = await workspace(orca);
    const cfg = await settings(orca);
    const setup = await buildValidationSetup(ws.path, cfg);
    const { files } = await readChangeSet(ws, cfg.stagedOnly);
    const subjects = await readSubjects(ws);
    const scopes = collectScopeCandidates(setup.scopeEnum, files, subjects);
    return {
      types: setup.typeEnum,
      scopes: scopes.candidates,
      scopeRestricted: scopes.restricted,
      issue: extractIssueKey(ws.branch, subjects),
      config: { source: setup.source, path: setup.configPath, warnings: setup.warnings }
    };
  });

  orca.panels.handle('composeMessage', async (fields) => {
    const ws = await workspace(orca);
    const cfg = await settings(orca);
    const warnings = composeWarnings(fields || {});
    const message = composeCommitMessage(fields || {});
    const payload = await validationPayload(ws, cfg, message);
    return { message, warnings, ...payload };
  });

  orca.panels.handle('generateMessage', async (input, context) => {
    const cancelKey = String((input && input.cancelKey) || 'default');
    const registration = registerGeneration(cancelKey, context);
    try {
      const ws = await workspace(orca);
      const cfg = await settings(orca);
      const key = await apiKey(orca);
      const { diff, files } = await readChangeSet(ws, cfg.stagedOnly);
      const setup = await buildValidationSetup(ws.path, cfg);
      const budgeted = budgetDiff(diff, normaliseBudget(cfg.diffBudget));
      const prompt = buildCommitMessagePrompt({
        diff: budgeted.text,
        files,
        types: setup.typeEnum,
        suffix: cfg.customPromptSuffix
      });
      const raw = await callProvider(cfg, key, prompt, { signal: registration.controller.signal });
      const message = normalizeGeneratedMessage(raw);
      if (!message) throw new Error('The model returned an empty commit message.');
      const validation = validateCommitMessage(message, setup.rules);
      return {
        message,
        validation,
        config: { source: setup.source, path: setup.configPath, warnings: setup.warnings },
        blockOnErrors: !!cfg.blockOnErrors,
        diffTruncated: budgeted.truncated
      };
    } catch (error) {
      if (registration.controller.signal.aborted) throw cancelledError();
      throw error;
    } finally {
      registration.dispose();
    }
  });

  orca.panels.handle('cancelGenerate', async ({ cancelKey }) => {
    const controller = activeGenerations.get(String(cancelKey || 'default'));
    if (!controller) return { cancelled: false };
    controller.abort();
    return { cancelled: true };
  });

  orca.panels.handle('fixMessage', async ({ message }) => {
    const ws = await workspace(orca);
    const cfg = await settings(orca);
    const setup = await buildValidationSetup(ws.path, cfg);
    let current = String(message == null ? '' : message);
    const applied = [];
    let validation = validateCommitMessage(current, setup.rules);
    for (let i = 0; i < 4 && validation.issues.length; i++) {
      const fixed = mechanicalFix(current, validation.issues);
      if (fixed.message === current) break;
      current = fixed.message;
      applied.push(...fixed.applied);
      validation = validateCommitMessage(current, setup.rules);
    }
    return { message: current, applied: Array.from(new Set(applied)), validation };
  });

  orca.panels.handle('listModels', async () => {
    const cfg = await settings(orca);
    const key = await apiKey(orca);
    const models = await discoverModels(cfg, key);
    return { models, provider: cfg.provider || 'openai-compatible', baseUrl: effectiveBaseUrl(cfg), model: cfg.model || '' };
  });

  orca.panels.handle('useLocalPreset', async ({ preset }) => {
    const url = LOCAL_PRESETS[String(preset || '')];
    if (!url) throw new Error('Unknown local preset: ' + String(preset));
    await orca.host.call('settings.set', { key: 'provider', value: preset });
    await orca.host.call('settings.set', { key: 'baseUrl', value: url });
    return { provider: preset, baseUrl: url };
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
    if (opts.commit && cfg.blockOnErrors) {
      const checked = await validationPayload(ws, cfg, message);
      if (checked.validation.errorCount > 0) {
        const detail = checked.validation.issues.filter((i) => i.level === 2).map((i) => i.message).join('; ');
        throw new Error('Commit message has commitlint errors: ' + detail);
      }
    }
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
