# Commit Helper for Orca

LLM-assisted commit message, branch, and annotated tag flow for Orca workspaces.

## Use

1. Install the plugin and allow its workspace:read, settings:own, secrets:own, and notifications:show capabilities.
2. Open the **Commit Helper** sidebar panel.
3. Enter a commit message, optionally click **Suggest branch + tag**.
4. Pick commit / push / tag and click **Execute**.

This plugin never force-pushes or renames branches. A new branch is always created from current HEAD. If a pre-tag merge fails, it runs git merge --abort.

## Settings

Branch name examples, tag examples/rules, provider, base URL and model are configured in Orca settings. The API key is stored with Orca's encrypted secrets store.
