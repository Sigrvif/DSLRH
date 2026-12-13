/** Non-default package roles retained outside the experimental group. */

/** Product role that does not require a default runtime mount. */
export type ProductPackageCategory = 'optional' | 'sdk' | 'build' | 'test' | 'web-distribution' | 'declarations'

/** One explicitly maintained package role and its reason. */
export interface ProductPackagePolicy {
  /** Why this package remains outside the experimental group. */
  readonly reason: string
  /** The supported product role checked against its directory. */
  readonly category: ProductPackageCategory
}

/**
 * Exceptions to default runtime reachability, keyed by repository-relative package directory.
 * Optional integrations may be reached by an optional bundle without becoming default capabilities.
 */
export const PRODUCT_PACKAGE_POLICY: Readonly<Record<string, ProductPackagePolicy>> = {
  'packages/core/agent-tool-presentation': { category: 'optional', reason: 'Deprecated selector retained for existing executor configurations.' },
  'packages/browser-use/browser-use': { category: 'optional', reason: 'Service definition used by explicitly selected browser providers.' },
  'packages/computer-use/computer-use': { category: 'optional', reason: 'Service definition used by explicitly selected computer providers.' },
  'packages/lsp/lsp': { category: 'optional', reason: 'Service definition for deployment-configured language servers.' },
  'packages/lsp/lsp-stdio': { category: 'optional', reason: 'Requires an explicit server list and language-server executables.' },
  'packages/lsp/tool-lsp': { category: 'optional', reason: 'Model tools selected together with a configured LSP provider.' },
  'packages/ssh/ssh': { category: 'optional', reason: 'Explicit remote connection and helper configuration.' },
  'packages/ssh/ssh-helper-runtime': { category: 'optional', reason: 'Private executable carrier for explicitly configured SSH connections.' },
  'packages/ssh/fs-ssh': { category: 'optional', reason: 'Remote filesystem provider selected in an SSH composition.' },
  'packages/ssh/sandbox-ssh': { category: 'optional', reason: 'Remote confinement provider selected in an SSH composition.' },
  'packages/ssh/subprocess-ssh': { category: 'optional', reason: 'Remote process provider selected in an SSH composition.' },
  'packages/storage/storage-sqlite': { category: 'optional', reason: 'Persistent storage requires an explicit database path and backend selection.' },
  'packages/subagent/subagent-acp': { category: 'optional', reason: 'Requires a configured external ACP agent command.' },
  'packages/subagent/subagent-claude-code': { category: 'optional', reason: 'Separately installed native Claude Code agent integration.' },
  'packages/subagent/subagent-codex': { category: 'optional', reason: 'Separately installed native Codex agent integration.' },
  'packages/subagent/subagent-dsh-sdk': { category: 'optional', reason: 'Requires an explicitly configured external DSH home.' },
  'packages/web/web-search-exa': { category: 'optional', reason: 'Alternative search provider requiring its own API credentials.' },
  'packages/web/web-search-perplexity': { category: 'optional', reason: 'Alternative search provider requiring its own API credentials.' },
  'packages/context/tmux-context': { category: 'optional', reason: 'Context contribution requiring a tmux pane.' },
  'packages/fs/tool-str-replace-editor': { category: 'optional', reason: 'Explicit alternative to the default filesystem editing tools.' },
  'packages/sdk/client': { category: 'sdk', reason: 'Published TypeScript embedding client runs in the consumer process.' },
  'packages/typert/generator': { category: 'build', reason: 'Build-time generation of type metadata.' },
  'packages/test-support/agent-loop-testkit': { category: 'test', reason: 'Published agent-loop test harness.' },
  'packages/test-support/tool-testkit': { category: 'test', reason: 'Shared tool definition and execution fixtures for tests and benchmarks.' },
  'packages/test-support/client-runtime': { category: 'test', reason: 'Published browser plugin test harness.' },
  'packages/test-support/llm-mock-server': { category: 'test', reason: 'Published model-provider test server.' },
  'packages/test-support/llm-replay': { category: 'test', reason: 'Published recorded-model replay harness.' },
  'packages/test-support/loader-smoke': { category: 'test', reason: 'Published plugin Loader smoke-test harness.' },
  'packages/test-support/remote-mock': { category: 'test', reason: 'Published typed Remote test proxies.' },
  'packages/test-support/session-snapshot': { category: 'test', reason: 'Published Session snapshot replay harness.' },
  'packages/client/web': { category: 'web-distribution', reason: 'Browser boot kernel bundled into the Web distribution.' },
  'packages/client/ui-dockkit': { category: 'web-distribution', reason: 'Layout library bundled into the Web distribution.' },
  'packages/util/package-manifest': { category: 'declarations', reason: 'Shared package metadata declarations have no runtime mount.' },
  // fork(sandbox-removal): DSLRH does not confine shell commands in-process (see
  // the fork(sandbox-removal) block in packages/bundle/base/cordis.patch.yml), so
  // the confinement providers, the preset service over them, and the PTC
  // script-execution seam they gate are unmounted by design. They stay maintained
  // non-experimental packages: their tests exercise them and a future composition
  // may mount them again.
  'packages/shell/bash-sandbox': { category: 'optional', reason: 'Sandboxed bash executor; DSLRH runs the plain local executor, so no product composition mounts this.' },
  'packages/shell/pwsh-sandbox': { category: 'optional', reason: 'Sandboxed PowerShell executor; DSLRH runs the plain local executor, so no product composition mounts this.' },
  'packages/fs/fs-sandbox': { category: 'optional', reason: 'File policy enforcement over a confinement provider; DSLRH runs provider-free, so no product composition mounts this.' },
  'packages/client/ui-permission-presets': { category: 'optional', reason: 'Client surface for the preset service the fork composition does not mount; kept beside it for a future composition.' },
  'packages/core/tool-executor-ptc': { category: 'optional', reason: 'PTC script executor over the sandbox seam; unmounted by fork(sandbox-removal).' },
  'packages/ptc-runtime/ptc-runtime': { category: 'optional', reason: 'PTC runtime engine without a mounted provider; unmounted by fork(sandbox-removal).' },
  'packages/workflow/tool-workflow': { category: 'optional', reason: 'Workflow tool whose engines are stranded without the PTC runtime; unmounted by fork(sandbox-removal).' },
  'packages/skill/superpowers-skills': { category: 'optional', reason: 'Bundled skill data exposed through DSH_BUNDLED_SKILL_DIR; no product composition imports it.' },
  // fork(apps): the app tools' core. It offers the model nothing until a composition
  // provides a driver for programs or pages, so only such a composition mounts it.
  'packages/computer-use/app-runner': { category: 'optional', reason: 'App tools core; a composition mounts it only together with a driver for programs or web pages.' },
  // fork(apps): the Apps panel; mounted by the same composition as app-runner.
  'packages/client/ui-sidebar-apps': { category: 'optional', reason: 'Apps panel; mounted only together with the app-runner whose remote it speaks to.' },
}
