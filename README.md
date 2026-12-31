# Commit Helper for Orca

LLM-assisted commit message, branch, and annotated tag flow for Orca workspaces.
Version 0.3.1 adds a static commitlint quality gate, a Compose builder,
Ollama / LM Studio presets, a custom commit prompt suffix, a fair diff budget,
and cancellation for message generation.

## Use

1. Install the plugin and allow its workspace:read, settings:own, secrets:own, and notifications:show capabilities.
2. Open the **Commit Helper** sidebar panel.
3. Optionally click **Generate message** (the **Cancel** button stops it), or fill the **Compose commit message** fields and click **Use composed message**. Both only fill the message textarea; they never commit.
4. Click **Auto-fix** to apply the small mechanical fixes a validation issue offers (trim trailing whitespace, trim the header, remove a trailing subject period, add a missing leading blank line).
5. Enter a message for manual edits. It is validated live; warnings never block.
6. Pick commit / push / tag and click **Execute**.

This plugin never force-pushes or renames branches. A new branch is always created from current HEAD. If a pre-tag merge fails, it runs git merge --abort.

## Commitlint validation (static, no Node runtime in the repo)

The panel validates the message after an LLM response, after Compose, and live while editing the message box.

Supported config files (commitlint search order, first match wins):
- `package.json` → `"commitlint"` field
- `.commitlintrc` (JSON)
- `.commitlintrc.json`
- `.commitlintrc.yaml` / `.commitlintrc.yml`

`extends: ["@commitlint/config-conventional"]` is built in. Other `extends` values are ignored and reported in the panel. JS/TS configs are not executed and npm packages are not loaded.

Supported rules: `type-enum`, `scope-enum`, `type-empty`, `scope-empty`,
`subject-empty`, `subject-full-stop`, `subject-max-length`,
`header-max-length`, `header-trim`, `body-leading-blank`,
`body-max-line-length`, `footer-leading-blank`, `footer-max-line-length`,
`body-empty`, `footer-empty`. Levels are 0 (off), 1 (warning) and 2 (error);
levels written as `off` / `warn` / `error` are also accepted. Rules outside this
list (for example `subject-case`) are not evaluated.

With no commitlint config, the built-in fallback uses the **Commit types** setting:
type-enum, subject non-empty, subject ≤ 72 characters, subject must not end with
a period, and body lines ≤ 100 characters. All fallback issues are warnings.

Invalid config files fall back to the built-in rules and show a warning.
**Block write when errors** (default off) makes level-2 errors block
`Execute` commits and block applying generated / composed messages;
warnings never block.

## Compose commit message

Fields: type → scope (suggested) → subject → optional body → breaking change
checkbox + description → issue prefix/edit. Checking breaking adds `!` to the
header and a `BREAKING CHANGE: <description>` footer; an empty description is a
warning. Scope candidates come from `scope-enum` when present (and are then
restricted to it), otherwise from changed files' top-level directories and the
scopes in the last 100 commit subjects. The issue prefill reuses the branch name
and recent subjects, accepting `PROJ-123` and `#123`; it is optional and the
message footer uses `Refs: <issue>`.

## Local models

The provider picker has **Ollama** (http://127.0.0.1:11434/v1) and
**LM Studio** (http://127.0.0.1:1234/v1) presets. Both reuse the
OpenAI-compatible client and need no API key. Use **Test connection / load
models** to call `GET /models` (Ollama falls back to `/api/tags`), pick a model,
or type a model name directly; the model stays editable. Only HTTPS or loopback
HTTP URLs are allowed. No local CLI is executed and no subscription login is used.

## Prompt controls

- **Custom commit prompt suffix** is appended to the commit message prompt.
- **Diff character budget** (default 12000) splits the diff fairly across files:
  each file gets an equal share and the unused budget from short files is
  redistributed. Truncated files end with `… [truncated]`. The budget applies to
  message generation and the branch/tag suggestion prompts.
- **Generate message** runs in the worker; **Cancel** aborts its in-flight
  provider request.

## Settings

Provider, base URL, model, branch name examples, tag rules, staged-only,
commit types, block write when errors, custom commit prompt suffix, and diff
character budget are configured in Orca settings (the panel also exposes the
0.3.1 controls under Model & validation settings). The API key is stored with
Orca's encrypted secrets store.

Orca has no public contribution point inside its own source control commit
message box, so all of this lives in the Commit Helper panel.
