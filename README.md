# cpa-models-key

Choose which models each API key sees in CLIProxyAPI (CPA). Create reusable groups of model IDs, assign one or more groups to a key, and preview the result before saving. The settings panel is in Spanish.

**Visibility only, not authorization.** Filtering `GET /v1/models` does not prevent a client from requesting a hidden model by ID. Use a separate authorization policy if you need to restrict inference or spending.

## Install from the CPA Store

Tested with CPA 8.2.0 on Linux amd64. Add this source to the existing `plugins` section of your **CPA configuration**, not Docker Compose. Keep your other sources and plugin settings.

```yaml
plugins:
  enabled: true
  store-sources:
    - https://raw.githubusercontent.com/soloaplicaciones/cpa-plugins/main/registry.json
```

CPA includes the official Store automatically. Reload your configuration, open **Plugins → Store**, refresh, and install `cpa-models-key` by `soloaplicaciones`. CPA verifies the ZIP checksum. The source alone does not install plugins.

Open **cpa-models-key** in Management Center or visit `/v0/resource/plugins/cpa-models-key/settings` on your CPA host. Use HTTPS or localhost and sign in with your management key, not an inference key.

## Moving from key-model-catalog 1.0.0

`v0.1.0` starts a new release series under a **different plugin ID**. This is not an in-place Store update.

1. Back up `plugins/key-model-catalog/catalog.json` if you saved groups. If `CPA_CATALOG_FILE` is set, back up that file instead and keep the same setting.
2. Replace the old Store URL with the one above. Disable `key-model-catalog` before enabling the new plugin. Running both filters can hide more models than intended.
3. If you use the default path, copy the backup to `plugins/cpa-models-key/catalog.json` **before** installing. Create the directory if needed. Do not overwrite an existing catalog. No schema conversion is required.
4. Install the new plugin, verify the groups and test each key. Keep the backup until you have checked the results.

## Configure visibility

The picker reads CPA's published catalog, including virtual aliases registered by [Model Router](https://github.com/markhuangai/cpa-plugin-model-router). Refresh the picker after saving routes. Search for `combo/` if you use that prefix. Aliases are marked **Model Router** even without a prefix. Selecting `combo/gpt-6.3-astra` does not select `gpt-6.3-astra` or any fallback target. Existing groups are not expanded automatically.

In **Grupos**, select **Nuevo grupo**, name the group and pick exact model IDs. In **Claves**, select a key, choose its groups and click **Guardar**. Refresh the model list in clients that cache it.

| Assignment | Models returned |
| --- | --- |
| No assignment | Original CPA catalog |
| Explicit empty assignment | No models |
| One or more groups | Union of the selected IDs present in CPA, preserving CPA order and metadata |

When assignments exist but CPA supplies no caller identity, the list is empty. The browser derives `caller_scope` locally. The catalog contains groups and derived identifiers, not raw API keys. Treat it as private. Missing keys in a management response do not cause assignments to be deleted. A stale save returns HTTP 409; reload and review your changes.

## Storage and manual installation

Persist the writable directory `plugins/cpa-models-key/` relative to the CPA working directory. To use another location, set `CPA_CATALOG_FILE` to an absolute path. Mount the directory rather than the file because writes use atomic replacement. Use one writer per file.

For manual installation, download `cpa-models-key.so` from the [release](https://github.com/soloaplicaciones/cpa-models-key/releases/tag/v0.1.1) or build with Go 1.24+, CGO and a C compiler compatible with the host:

```sh
go test ./...
mkdir -p dist
CGO_ENABLED=1 go build -trimpath -buildmode=c-shared -ldflags='-s -w' -o dist/cpa-models-key.so .
```

Place the library in `plugins/linux/amd64/`, enable `plugins.enabled` and `plugins.configs.cpa-models-key.enabled`, then restart CPA. Do not install a second copy alongside a Store-managed library.

## Credits

Independent project. The CGO bridge, protocol types, list processing and parts of the management session integration adapt [LTbinglingfeng/key-model-access](https://github.com/LTbinglingfeng/key-model-access) under the [MIT license](LICENSE). This plugin does not implement that project's authorization policies.
