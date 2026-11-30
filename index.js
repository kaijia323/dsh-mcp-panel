/**
 * Host half of the MCP panel.
 *
 * The page itself is drawn by the Client half; this half publishes the read-only
 * snapshot that page renders and applies the add / edit / remove operations the
 * page asks for, over the authenticated Fetch channel the rest of the Web UI
 * uses (`connection.fetch`, mounted under `/api`).
 *
 * Reading:
 * - Tools. An MCP server's tools are the ones named `mcp__<serverName>__<tool>`.
 *   They are registered in the scope an Agent inherits rather than in the
 *   context-global layer, so they are collected through every live Agent's view
 *   (`definitions(agent)` / `getAll(agent)` / the per-scope `visible(agent)`
 *   view) and the context-global view is folded in. The alpha line renamed that
 *   API, and a PTC root hides its bindings from `getAll()`, so the scan unions
 *   every readable view instead of trusting one method name.
 * - MCP manager. `mcpManager`, when mounted, owns the profile-configured and
 *   plugin-registered servers. Its live status is authoritative, and its
 *   reported tool count covers servers whose tools load on demand.
 * - Rows. `ctx.configEditor.entries()` holds every addressable profile row. A
 *   `@deepseek-ai/dsh-mcp-client` row names its server, transport and endpoint;
 *   its `disabled` flag and cordis fiber state give the status. A plugin that
 *   ships an MCP server inside itself declares no server name, so such a row is
 *   paired with one leftover tool namespace when the pairing is unambiguous.
 *   MCP infrastructure packages (the manager, account and resources bridges) are
 *   never treated as such a row.
 * - Discovery event. A custom MCP client plugin describes its servers on
 *   `mcp-panel/discover` through `ctx.parallel` when the context offers it.
 * - Config endpoints. A row whose config names `mcpUrl`, `mcpEndpoint`, or an
 *   absolute `url` / `endpoint` / `baseUrl` whose path ends in `/mcp` is the
 *   last-resort source.
 *
 * Writing:
 * - A server the panel manages is one row of the profile's `cordis.patch.yml`:
 *   `- insert: [{ id, name: '@deepseek-ai/dsh-mcp-client', config }]`. Adding,
 *   changing and removing a server edits that document and lets the profile
 *   watcher (or one nudge) recompose it, which is exactly what a hand edit does.
 *   The write is atomic, keeps a copy of the previous text, and restores it when
 *   the expected entry never shows up.
 * - Editing an existing row goes through `ctx.configEditor.edit`, so validation
 *   and persistence stay on the Harness's own path.
 *
 * Secrets stay out of the payload on purpose: environment and header *values*
 * are never sent to the page — editing shows the keys and only replaces values
 * the user types. A URL loses its userinfo and query; when that removed
 * something, the page leaves the field empty and keeps the stored value.
 */

import { readFile, rename, utimes, writeFile } from 'node:fs/promises'
import { parseDocument, isMap, isSeq } from 'yaml'

/** Package name of the MCP client bridge; one row per configured server. */
const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/** This bundle's own package name, so it never lists itself. */
const OWN_PACKAGE = 'dsh-mcp-panel'

/** The MCP server manager that owns the DSH-configured and plugin-registered servers. */
const MCP_MANAGER_PACKAGE = '@deepseek-ai/dsh-mcp-manager'

/**
 * DSH packages that host MCP infrastructure rather than one plugin's own MCP
 * server. They are mounted next to the servers they serve, carry "mcp" in their
 * package name, but expose no server namespace of their own, so the bridge
 * pairing must never treat one as an MCP provider row.
 */
const INFRASTRUCTURE_MCP_PACKAGES = new Set([
  MCP_MANAGER_PACKAGE,
  '@deepseek-ai/dsh-mcp-account',
  '@deepseek-ai/dsh-mcp-resources',
])

/** Path of the snapshot on the shared API channel. */
const ROUTE_PATH = '/api/mcp-panel/servers'

/** Prefix of every tool name an MCP server registers: `mcp__<server>__<tool>`. */
const TOOL_PREFIX = 'mcp__'

/** Separator between the server namespace and the raw tool name. */
const TOOL_SEPARATOR = '__'

/** `FiberState` values, as cordis declares them. */
const FIBER_STATE = { pending: 0, loading: 1, active: 2, failed: 3, disposed: 4, unloading: 5 }

/** How long a write waits for the profile to show its result. */
const APPLY_TIMEOUT_MS = 12000

/** How long the panel waits for plugins to answer the discovery event. */
const DISCOVERY_TIMEOUT_MS = 500

/** YAML tag the profile patch may carry for loader expressions. */
const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (value) => value }

export const inject = ['connection', 'configEditor', 'tools']

/** Answer with JSON and no caching, so a refresh always re-reads the Host. */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** A failed operation the page can show as one sentence. */
class OperationError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** Keep only the string entries of a value that should be a string list. */
function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

/**
 * Describe where a server lives without leaking credentials.
 * @returns `{ text, withheld }` — display text, and whether a part was removed.
 */
function targetOf(config) {
  if (config.transport === 'streamable-http' || config.transport === 'http') {
    if (typeof config.url !== 'string' || config.url === '') return { text: '', withheld: false }
    try {
      const url = new URL(config.url)
      const withheld =
        url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
      return { text: `${url.origin}${url.pathname}`, withheld }
    } catch {
      // Not an absolute URL: still never echo a query, hash or credentials.
      const raw = String(config.url)
      const cut = raw.search(/[?#]/)
      return cut === -1 ? { text: raw, withheld: false } : { text: raw.slice(0, cut), withheld: true }
    }
  }
  if (config.transport === 'stdio') {
    const parts = [config.command, ...strings(config.args)].filter(
      (part) => typeof part === 'string' && part !== '',
    )
    return { text: parts.join(' '), withheld: false }
  }
  return { text: '', withheld: false }
}

/** Fiber state → the coarse status word the page shows. */
function statusOf(entry) {
  if (entry.disabled) return 'disabled'
  const state = entry.fiber?.state
  if (state === FIBER_STATE.active) return 'active'
  if (state === FIBER_STATE.failed) return 'failed'
  if (
    state === FIBER_STATE.pending ||
    state === FIBER_STATE.loading ||
    state === FIBER_STATE.unloading
  ) {
    return 'starting'
  }
  return 'idle'
}

/** First non-empty string among the candidates. */
function detailOf(values) {
  for (const value of values) if (typeof value === 'string' && value !== '') return value
  return ''
}

/**
 * Map one managed server's live status to the page's coarse status word.
 *
 * The manager's own status says more than a fiber state does: a connection is
 * in flight, waiting for credentials, backing off, or terminally failed. The
 * reported tool count matters too — an `on-demand` server keeps its tools out
 * of every tool list, so the manager's count is the only one there is.
 */
function managedStatusOf(view, configured) {
  const fallback = configured?.enabled === false ? 'disabled' : 'idle'
  const status = view?.status
  if (status === null || typeof status !== 'object') {
    return { status: fallback, statusDetail: '', reportedToolCount: 0 }
  }
  switch (status.state) {
    case 'connected':
      return {
        status: 'active',
        statusDetail: '',
        reportedToolCount: typeof status.toolCount === 'number' ? status.toolCount : 0,
      }
    case 'connecting':
    case 'reconnecting':
    case 'waiting-credentials':
    case 'waiting-authorization': {
      // A first-ever connect attempt has no failure to report yet.
      const quiet = status.state === 'connecting' && status.attempt === 0
      return {
        status: 'starting',
        statusDetail: quiet ? '' : detailOf([status.lastError, status.reason, status.state]),
        reportedToolCount: 0,
      }
    }
    case 'disabled':
      return { status: 'disabled', statusDetail: '', reportedToolCount: 0 }
    case 'failed':
      return {
        status: 'failed',
        statusDetail: detailOf([status.lastError, status.reason]),
        reportedToolCount: 0,
      }
    case 'closed':
      return { status: 'idle', statusDetail: '', reportedToolCount: 0 }
    default:
      return { status: fallback, statusDetail: '', reportedToolCount: 0 }
  }
}

/**
 * The `servers` map of the MCP manager's live config.
 *
 * The manager exposes it as a Cordis volatile cell; the manager's own row is
 * the fallback while the service is not reachable through `ctx.get`.
 */
function configuredServersOf(manager, managerRow) {
  const live = manager?.config?.servers
  let servers
  if (live !== undefined && live !== null) {
    try {
      servers = typeof live.get === 'function' ? live.get() : live
    } catch {
      servers = undefined
    }
  }
  if (servers === undefined || servers === null) {
    servers = managerRow?.fiber?.config?.servers ?? managerRow?.options?.config?.servers ?? {}
  }
  return servers !== null && typeof servers === 'object' ? servers : {}
}

/** The manager's live per-server views; one bad read must not blank the panel. */
function managedViewsOf(manager) {
  try {
    const views = typeof manager?.list === 'function' ? manager.list() : []
    return Array.isArray(views) ? views : []
  } catch {
    return []
  }
}

/** Every server name the MCP manager knows: configured entries and registrations. */
function managedServerNames(manager, managerRow) {
  const names = new Set()
  for (const view of managedViewsOf(manager)) {
    if (typeof view?.name === 'string' && view.name !== '') names.add(view.name)
  }
  for (const name of Object.keys(configuredServersOf(manager, managerRow))) names.add(name)
  return names
}

/** Whether a row looks like a plugin that ships an MCP server inside it. */
function isMcpProviderRow(moduleName) {
  if (typeof moduleName !== 'string' || moduleName === '') return false
  if (moduleName === MCP_CLIENT_PACKAGE || moduleName === OWN_PACKAGE) return false
  if (INFRASTRUCTURE_MCP_PACKAGES.has(moduleName)) return false
  return /mcp/i.test(moduleName)
}

/**
 * Read one scope's tool definitions through the live ToolsService.
 *
 * The service has no stable "list everything in this scope" call across the
 * alpha line: older builds exposed `definitions(scope)`, 0.2.3 exposes
 * `getAll(scope)`, and a PTC root (the default preset) answers `getAll()` with
 * its single `run_code` program entry only. The service's per-scope
 * `visible(scope)` view still lists every registration the scope holds, so the
 * scan unions whatever the live service actually offers. `definitions` stays
 * first for forward compatibility.
 * @param ctx - Host context whose `tools` service is read.
 * @param agent - Viewing Agent, or undefined for the context-global view.
 * @returns Collected definitions and the readers that failed.
 */
function toolDefinitionsOf(ctx, agent) {
  const service = ctx.tools
  const definitions = []
  const failures = []
  let readers = 0
  let readable = 0
  const collect = (label, read) => {
    readers += 1
    try {
      const value = read()
      if (!Array.isArray(value)) {
        failures.push(`${label} did not return an array`)
        return
      }
      readable += 1
      for (const definition of value) {
        if (typeof definition?.name === 'string') definitions.push(definition)
      }
    } catch (error) {
      failures.push(`${label}: ${messageOf(error)}`)
    }
  }
  if (typeof service?.definitions === 'function') {
    collect('tools.definitions()', () => service.definitions(agent))
  }
  if (typeof service?.getAll === 'function') {
    collect('tools.getAll()', () => service.getAll(agent))
  }
  // A PTC root answers getAll() with only `run_code`; visible() is the scope view
  // that still carries the registrations its program bindings were made from.
  if (typeof service?.visible === 'function') {
    readers += 1
    try {
      const candidates = service.visible(agent)
      if (!(candidates instanceof Map)) {
        failures.push('tools.visible() did not return a Map')
      } else {
        readable += 1
        for (const candidate of candidates.values()) {
          if (typeof candidate?.name === 'string') definitions.push(candidate)
        }
      }
    } catch (error) {
      failures.push(`tools.visible(): ${messageOf(error)}`)
    }
  }
  if (readers === 0) {
    failures.push('the tools service exposes no readable list (definitions/getAll/visible)')
  }
  return { definitions, failures, readable }
}

/** Readable label for one Agent in a scan diagnostic. */
function agentLabel(agent) {
  const id = agent?.id ?? agent?.name
  return typeof id === 'string' && id !== '' ? id : 'unknown'
}

/**
 * Every registered tool name with its description.
 *
 * MCP tools live in an Agent scope, so the per-Agent view is the one that holds
 * them; the context-global view covers everything else. Reading both keeps the
 * panel useful whether or not a Session is live. Every failing reader is
 * reported, even when another reader for the same scope succeeded: the ones
 * that still work must not hide an API that drifted away.
 */
function registeredTools(ctx) {
  const tools = new Map()
  const remember = (definition) => {
    if (typeof definition?.name !== 'string') return
    let description = ''
    try {
      // A lazy description getter (for example PTC `run_code`) must not fail it.
      if (typeof definition.description === 'string') description = definition.description
    } catch {
      description = ''
    }
    tools.set(definition.name, description)
  }
  let liveAgents = 0
  const failures = []
  const scan = (scope, label) => {
    const result = toolDefinitionsOf(ctx, scope)
    for (const definition of result.definitions) remember(definition)
    for (const failure of result.failures) failures.push(`${label}: ${failure}`)
  }
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  if (agents !== undefined && typeof agents.list === 'function') {
    for (const agent of agents.list()) {
      liveAgents += 1
      scan(agent, `agent ${agentLabel(agent)}`)
    }
  }
  scan(undefined, 'context-global view')
  const toolScanError = failures.join('; ')
  if (toolScanError !== '') {
    try {
      ctx.logger?.warn?.(`mcp-panel: tool scan incomplete: ${toolScanError}`)
    } catch {
      // Logging is best-effort; the snapshot carries the same diagnostic.
    }
  }
  return { tools, liveAgents, toolScanError }
}

/** Group tools by the `mcp__<server>__` namespace they live under. */
function toolsByServer(tools) {
  const grouped = new Map()
  for (const [name, description] of tools) {
    if (!name.startsWith(TOOL_PREFIX)) continue
    const rest = name.slice(TOOL_PREFIX.length)
    const split = rest.indexOf(TOOL_SEPARATOR)
    if (split <= 0) continue
    const server = rest.slice(0, split)
    const list = grouped.get(server) ?? []
    list.push({ name: rest.slice(split + TOOL_SEPARATOR.length), description })
    grouped.set(server, list)
  }
  for (const list of grouped.values()) list.sort((left, right) => left.name.localeCompare(right.name))
  return grouped
}

/** The part of a row's config the page may see while editing it. */
function editableConfigOf(config) {
  const target = targetOf(config)
  const http = config.transport === 'streamable-http' || config.transport === 'http'
  return {
    transport: typeof config.transport === 'string' ? config.transport : '',
    command: typeof config.command === 'string' ? config.command : '',
    args: strings(config.args),
    cwd: typeof config.cwd === 'string' ? config.cwd : '',
    url: http && !target.withheld && typeof config.url === 'string' ? config.url : '',
    target: target.text,
    targetWithheld: target.withheld,
    envKeys: Object.keys(config.env ?? {}),
    headerKeys: Object.keys(config.headers ?? {}),
  }
}

/** Build the page's server record, normalizing `toolCount` and `statusDetail`. */
function serverRecord(fields) {
  const tools = Array.isArray(fields.tools) ? fields.tools : []
  const reported = typeof fields.toolCount === 'number' ? fields.toolCount : tools.length
  return {
    ...fields,
    tools,
    toolCount: Math.max(reported, tools.length),
    statusDetail: typeof fields.statusDetail === 'string' ? fields.statusDetail : '',
  }
}

/** A server row whose namespace came from configuration or a unique pairing. */
function rowServer(entry, config, serverName, toolsByName, patchIds) {
  const target = targetOf(config)
  const rowId = String(entry.options?.id ?? entry.id ?? '')
  const managed = entry.options?.name === MCP_CLIENT_PACKAGE && patchIds.has(rowId)
  return serverRecord({
    id: serverName,
    serverName,
    origin: entry.options?.name === MCP_CLIENT_PACKAGE ? 'configured' : 'plugin',
    provider: String(entry.options?.name ?? ''),
    rowId,
    editable: managed,
    config: editableConfigOf(config),
    transport: typeof config.transport === 'string' ? config.transport : '',
    target: target.text,
    targetWithheld: target.withheld,
    status: statusOf(entry),
    tools: toolsByName.get(serverName) ?? [],
    envKeys: Object.keys(config.env ?? {}),
    headerKeys: Object.keys(config.headers ?? {}),
  })
}

// ---------------------------------------------------------------------------
// automatic discovery
// ---------------------------------------------------------------------------

/**
 * Every server the MCP manager owns: its configured `servers` map plus the
 * names plugins registered at runtime. Configured entries carry transport,
 * endpoint and key names; the live view carries the connection state.
 */
function collectManagedServers(manager, managerRow, toolsByName, claimed, claimedRowIds, servers) {
  const configured = configuredServersOf(manager, managerRow)
  const views = managedViewsOf(manager)
  const viewByName = new Map()
  for (const view of views) {
    if (typeof view?.name === 'string' && view.name !== '' && !viewByName.has(view.name)) {
      viewByName.set(view.name, view)
    }
  }
  const rowId = String(managerRow?.options?.id ?? 'mcp-manager')
  const names = new Set([...viewByName.keys(), ...Object.keys(configured)])
  for (const name of names) {
    if (name === '' || claimed.has(name)) continue
    claimed.add(name)
    claimedRowIds.add(rowId)
    const config = configured[name] ?? {}
    const { status, statusDetail, reportedToolCount } = managedStatusOf(
      viewByName.get(name),
      config,
    )
    const target = targetOf(config)
    const tools = toolsByName.get(name) ?? []
    servers.push(
      serverRecord({
        id: name,
        serverName: name,
        origin: Object.hasOwn(configured, name) ? 'managed' : 'plugin',
        provider: MCP_MANAGER_PACKAGE,
        rowId,
        editable: false,
        config: null,
        transport: typeof config.transport === 'string' ? config.transport : '',
        target: target.text,
        targetWithheld: target.withheld,
        status,
        statusDetail,
        toolCount: Math.max(tools.length, reportedToolCount),
        tools,
        envKeys: Object.keys(config.env ?? {}),
        headerKeys: Object.keys(config.headers ?? {}),
      }),
    )
  }
}

/**
 * Sanitized display target and inferred transport for one `mcp-panel/discover`
 * descriptor. A URL never reaches the page with its userinfo, query or hash.
 */
function discoveredTargetOf(descriptor) {
  if (typeof descriptor.url === 'string' && descriptor.url !== '') {
    return { transport: 'streamable-http', ...targetOf({ transport: 'streamable-http', url: descriptor.url }) }
  }
  if (typeof descriptor.command === 'string' && descriptor.command !== '') {
    return {
      transport: 'stdio',
      ...targetOf({ transport: 'stdio', command: descriptor.command, args: strings(descriptor.args) }),
    }
  }
  const declared = typeof descriptor.target === 'string' ? descriptor.target : ''
  if (declared === '') return { transport: '', text: '', withheld: false }
  if (/^https?:\/\//i.test(declared)) {
    return {
      transport: 'streamable-http',
      ...targetOf({ transport: 'streamable-http', url: declared }),
    }
  }
  return { transport: '', text: declared, withheld: false }
}

/** Turn one discovery descriptor into the page's record, or `null` when unusable. */
function discoveredServer(descriptor, claimed, claimedRowIds) {
  if (descriptor === null || typeof descriptor !== 'object') return null
  const serverName = typeof descriptor.serverName === 'string' ? descriptor.serverName.trim() : ''
  if (serverName === '' || claimed.has(serverName)) return null
  const target = discoveredTargetOf(descriptor)
  const declaredTransport = typeof descriptor.transport === 'string' ? descriptor.transport : ''
  const transport = declaredTransport !== '' ? declaredTransport : target.transport
  const tools = (Array.isArray(descriptor.tools) ? descriptor.tools : [])
    .filter((tool) => typeof tool?.name === 'string' && tool.name !== '')
    .map((tool) => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const rowId =
    descriptor.rowId === undefined || descriptor.rowId === null ? '' : String(descriptor.rowId)
  claimed.add(serverName)
  if (rowId !== '') claimedRowIds.add(rowId)
  return serverRecord({
    id: serverName,
    serverName,
    origin: 'plugin',
    provider: typeof descriptor.provider === 'string' ? descriptor.provider : '',
    rowId,
    editable: false,
    config: null,
    transport,
    target: target.text,
    targetWithheld: target.withheld,
    status:
      typeof descriptor.status === 'string' && descriptor.status !== ''
        ? descriptor.status
        : 'active',
    statusDetail: typeof descriptor.statusDetail === 'string' ? descriptor.statusDetail : '',
    tools,
    envKeys: strings(descriptor.envKeys),
    headerKeys: strings(descriptor.headerKeys),
  })
}

/**
 * Dispatch the `mcp-panel/discover` event with a hard cap, so one plugin that
 * never answers cannot stall a GET. A failing listener is isolated too: it
 * neither hides what other listeners reported nor fails the snapshot.
 */
async function dispatchDiscovery(ctx, report) {
  if (typeof ctx.parallel !== 'function') return
  let timer
  try {
    await Promise.race([
      Promise.resolve(ctx.parallel('mcp-panel/discover', report)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DISCOVERY_TIMEOUT_MS)
      }),
    ])
  } catch {
    // Discovery is best effort; the rows below still describe what is mounted.
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Ask every plugin on the discovery event to describe the servers it contributes. */
async function discoverPluginServers(ctx, claimed, claimedRowIds, servers) {
  await dispatchDiscovery(ctx, (input) => {
    for (const descriptor of Array.isArray(input) ? input : [input]) {
      const record = discoveredServer(descriptor, claimed, claimedRowIds)
      if (record !== null) servers.push(record)
    }
  })
}

/** Server names plugins announce on the discovery event, for duplicate checks. */
async function discoveredServerNames(ctx) {
  const names = new Set()
  await dispatchDiscovery(ctx, (input) => {
    for (const descriptor of Array.isArray(input) ? input : [input]) {
      if (descriptor === null || typeof descriptor !== 'object') continue
      const name = typeof descriptor.serverName === 'string' ? descriptor.serverName.trim() : ''
      if (name !== '') names.add(name)
    }
  })
  return names
}

/** The MCP endpoint a plugin row's config points at, when it declares one. */
function configEndpointOf(config) {
  if (config === null || typeof config !== 'object') return ''
  for (const key of ['mcpUrl', 'mcpEndpoint']) {
    const value = config[key]
    if (typeof value === 'string' && value !== '') return value
  }
  for (const key of ['url', 'endpoint', 'baseUrl']) {
    const value = config[key]
    if (typeof value !== 'string' || value === '') continue
    try {
      const pathname = new URL(value).pathname
      if (pathname.endsWith('/mcp') || pathname.endsWith('/mcp/')) return value
    } catch {
      // Not an absolute URL, so it cannot name an MCP endpoint.
    }
  }
  return ''
}

/**
 * Rows that configure an MCP endpoint without declaring a server namespace.
 * This is the last resort: a plugin whose config names `/mcp` is very likely
 * exposing that server under its own row id.
 */
function collectEndpointServers(rows, toolsByName, claimed, claimedRowIds, servers) {
  for (const entry of rows) {
    const moduleName = typeof entry.options?.name === 'string' ? entry.options.name : ''
    if (moduleName === '' || moduleName === OWN_PACKAGE || moduleName === MCP_CLIENT_PACKAGE) continue
    if (INFRASTRUCTURE_MCP_PACKAGES.has(moduleName)) continue
    const rowId = String(entry.options?.id ?? entry.id ?? '')
    if (rowId !== '' && claimedRowIds.has(rowId)) continue
    const config = entry.fiber?.config ?? entry.options?.config ?? {}
    const url = configEndpointOf(config)
    if (url === '') continue
    const serverName = rowId !== '' ? rowId : moduleName
    if (claimed.has(serverName)) continue
    claimed.add(serverName)
    if (rowId !== '') claimedRowIds.add(rowId)
    const target = targetOf({ transport: 'streamable-http', url })
    servers.push(
      serverRecord({
        id: serverName,
        serverName,
        origin: 'plugin',
        provider: moduleName,
        rowId,
        editable: false,
        config: null,
        transport: 'streamable-http',
        target: target.text,
        targetWithheld: target.withheld,
        status: statusOf(entry),
        statusDetail: '',
        tools: toolsByName.get(serverName) ?? [],
        envKeys: [],
        headerKeys: [],
      }),
    )
  }
}

// ---------------------------------------------------------------------------
// profile patch document
// ---------------------------------------------------------------------------

/** Read the profile patch document the panel may write to. */
async function readPatch(ctx) {
  const path = ctx.configEditor.documentPath
  let text = '[]\n'
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const document = parseDocument(text, { customTags: [JS_TAG] })
  if (document.errors[0] !== undefined) throw document.errors[0]
  if (document.contents === null) document.contents = document.createNode([])
  if (!isSeq(document.contents)) throw new Error('profile patch must be a YAML sequence')
  document.contents.flow = false
  return { path, text, document }
}

/** Persist the document atomically and make sure the profile watcher sees it. */
async function writePatch(path, document) {
  const text = String(document)
  const temporary = `${path}.mcp-panel.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
  const now = new Date()
  await utimes(path, now, now)
  return text
}

/** Row ids the profile patch itself defines, directly or inside an `insert`. */
async function patchRowIds(ctx) {
  const ids = new Set()
  try {
    const { document } = await readPatch(ctx)
    for (const item of document.contents.items) {
      if (!isMap(item)) continue
      const direct = item.get('id')
      if (direct !== undefined) ids.add(String(direct))
      const insert = item.get('insert')
      if (!isSeq(insert)) continue
      for (const row of insert.items) {
        if (!isMap(row)) continue
        const id = row.get('id')
        if (id !== undefined) ids.add(String(id))
      }
    }
  } catch {
    // An unreadable patch just means nothing is editable.
  }
  return ids
}

/** Append one `insert` block holding a single MCP client row. */
function appendServerRow(document, id, config) {
  document.add(
    document.createNode({
      insert: [{ id, name: MCP_CLIENT_PACKAGE, config }],
    }),
  )
}

/** Drop every row with this id: direct rows, `insert` rows, empty `insert` blocks. */
function removeServerRows(document, id) {
  let removed = false
  const items = document.contents.items
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (!isMap(item)) continue
    const direct = item.get('id')
    if (direct !== undefined && String(direct) === id && !item.has('insert')) {
      document.delete(index)
      removed = true
      continue
    }
    const insert = item.get('insert')
    if (!isSeq(insert)) continue
    for (let row = insert.items.length - 1; row >= 0; row -= 1) {
      const candidate = insert.items[row]
      if (!isMap(candidate)) continue
      if (String(candidate.get('id') ?? '') !== id) continue
      document.deleteIn([index, 'insert', row])
      removed = true
    }
    const after = document.contents.items[index]?.get?.('insert')
    if (isSeq(after) && after.items.length === 0) document.delete(index)
  }
  return removed
}

/** Wait until the profile shows the result of a write. */
async function waitForApplied(predicate, timeoutMs = APPLY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return predicate()
}

/** Nudge the profile watcher by refreshing the patch file's timestamps. */
async function nudgePatch(path) {
  const now = new Date()
  await utimes(path, now, now)
}

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

/** One mutation at a time: two writes must not interleave. */
let mutationQueue = Promise.resolve()
function serialized(operation) {
  const run = mutationQueue.then(operation, operation)
  mutationQueue = run.catch(() => {})
  return run
}

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Read an add/edit payload into the concrete values it asks to store.
 * A field the page leaves empty keeps the stored value, which is how a URL
 * whose credentials the page never received survives an edit.
 */
function readInput(body, { requireName, keep = {} }) {
  const serverName = typeof body.serverName === 'string' ? body.serverName.trim() : ''
  if (requireName && !SERVER_NAME_PATTERN.test(serverName)) {
    throw new OperationError(
      'invalid-name',
      'Server name must be 1-32 characters of letters, digits, "-" or "_".',
    )
  }
  const transport =
    body.transport === 'streamable-http'
      ? 'streamable-http'
      : body.transport === 'stdio'
        ? 'stdio'
        : ''
  if (transport === '') {
    throw new OperationError('invalid-transport', 'Transport must be stdio or streamable-http.')
  }
  if (transport === 'stdio') {
    const typed = typeof body.command === 'string' ? body.command.trim() : ''
    const command = typed !== '' ? typed : typeof keep.command === 'string' ? keep.command : ''
    if (command === '') throw new OperationError('invalid-command', 'A stdio server needs a command.')
    const args = Array.isArray(body.args)
      ? strings(body.args).map((part) => part.trim()).filter((part) => part !== '')
      : strings(keep.args)
    const typedCwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
    const cwd = typedCwd !== '' ? typedCwd : typeof keep.cwd === 'string' ? keep.cwd : ''
    return { transport, serverName, command, args, cwd, url: '' }
  }
  const typedUrl = typeof body.url === 'string' ? body.url.trim() : ''
  const url = typedUrl !== '' ? typedUrl : typeof keep.url === 'string' ? keep.url : ''
  if (url === '') throw new OperationError('invalid-url', 'An HTTP server needs a URL.')
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new OperationError('invalid-url', 'The URL must be an absolute http(s) address.')
  }
  return { transport, serverName, command: '', args: [], cwd: '', url }
}

/**
 * Merge the key/value rows the page sent with the values already stored.
 * A row with an empty value keeps the stored value; a key the page no longer
 * lists is dropped.
 */
function mergePairs(existing, rows) {
  const merged = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = typeof row?.key === 'string' ? row.key.trim() : ''
    if (key === '') continue
    const value = typeof row?.value === 'string' ? row.value : ''
    if (value !== '') merged[key] = value
    else if (typeof existing?.[key] === 'string') merged[key] = existing[key]
  }
  return merged
}

/** Build the row config a write stores. */
function buildConfig(input, current = {}) {
  const next = {
    serverName: input.serverName !== '' ? input.serverName : current.serverName,
    transport: input.transport,
  }
  if (input.transport === 'stdio') {
    next.command = input.command
    if (input.args.length > 0) next.args = input.args
    if (input.cwd !== '') next.cwd = input.cwd
    const env = mergePairs(current.env, input.envRows)
    if (Object.keys(env).length > 0) next.env = env
  } else {
    next.url = input.url
    const headers = mergePairs(current.headers, input.headerRows)
    if (Object.keys(headers).length > 0) next.headers = headers
  }
  if (current.failOnStartupError === true) next.failOnStartupError = true
  if (typeof current.toolCallTimeoutMs === 'number') {
    next.toolCallTimeoutMs = current.toolCallTimeoutMs
  }
  return next
}

/** Add one MCP server row to the profile patch. */
async function addServer(ctx, body) {
  const input = readInput(body, { requireName: true })
  input.envRows = body.env
  input.headerRows = body.headers
  const id = `mcp-${input.serverName}`
  const entries = ctx.configEditor.entries()
  if (entries.some((entry) => entry.options?.id === id) || (await patchRowIds(ctx)).has(id)) {
    throw new OperationError('duplicate', `A server row named "${id}" already exists.`, 409)
  }
  const takenNames = new Set(
    entries
      .filter((entry) => entry.options?.name === MCP_CLIENT_PACKAGE)
      .map((entry) => String(entry.options?.config?.serverName ?? entry.options?.id ?? '')),
  )
  for (const name of toolsByServer(registeredTools(ctx).tools).keys()) takenNames.add(name)
  const manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
  const managerRow = entries.find((entry) => entry.options?.name === MCP_MANAGER_PACKAGE)
  for (const name of managedServerNames(manager, managerRow)) takenNames.add(name)
  for (const name of await discoveredServerNames(ctx)) takenNames.add(name)
  if (takenNames.has(input.serverName)) {
    throw new OperationError('duplicate-name', `The server name "${input.serverName}" is already in use.`, 409)
  }

  const config = buildConfig(input)
  return serialized(async () => {
    const { path, text, document } = await readPatch(ctx)
    appendServerRow(document, id, config)
    await writePatch(path, document)
    const applied = await waitForApplied(() =>
      ctx.configEditor.entries().some((entry) => entry.options?.id === id),
    )
    if (!applied) {
      await nudgePatch(path)
      if (!(await waitForApplied(() => ctx.configEditor.entries().some((entry) => entry.options?.id === id), 6000))) {
        await writePatch(path, parseDocument(text, { customTags: [JS_TAG] }))
        throw new OperationError(
          'not-applied',
          'The row was written but the profile did not reload it; restart the harness to apply it.',
          500,
        )
      }
    }
    return { id, serverName: config.serverName }
  })
}

/** Change one managed server's config through the Harness's own editor. */
async function updateServer(ctx, body) {
  const id = typeof body.id === 'string' ? body.id : ''
  if (id === '') throw new OperationError('invalid-id', 'A server id is required.')
  const entry = ctx.configEditor.entries().find((candidate) => candidate.options?.id === id)
  if (entry === undefined) throw new OperationError('not-found', `No row named "${id}" exists.`, 404)
  if (entry.options?.name !== MCP_CLIENT_PACKAGE) {
    throw new OperationError('not-editable', 'This server is provided by a plugin, not by the profile patch.', 409)
  }
  if (!(await patchRowIds(ctx)).has(id)) {
    throw new OperationError('not-editable', 'This server row is not in the profile patch.', 409)
  }
  const current = entry.options?.config ?? {}
  const input = readInput({ ...body, serverName: '' }, { requireName: false, keep: current })
  input.serverName = String(current.serverName ?? '')
  input.envRows = body.env
  input.headerRows = body.headers
  const next = buildConfig(input, current)
  return serialized(async () => {
    await ctx.configEditor.edit(entry, () => next)
    return { id, serverName: input.serverName }
  })
}

/** Remove one managed server row from the profile patch. */
async function removeServer(ctx, body) {
  const id = typeof body.id === 'string' ? body.id : ''
  if (id === '') throw new OperationError('invalid-id', 'A server id is required.')
  const entry = ctx.configEditor.entries().find((candidate) => candidate.options?.id === id)
  if (entry !== undefined && entry.options?.name !== MCP_CLIENT_PACKAGE) {
    throw new OperationError('not-editable', 'This server is provided by a plugin, not by the profile patch.', 409)
  }
  return serialized(async () => {
    const { path, text, document } = await readPatch(ctx)
    const removed = removeServerRows(document, id)
    if (!removed) throw new OperationError('not-editable', 'This server row is not in the profile patch.', 409)
    await writePatch(path, document)
    const applied = await waitForApplied(
      () => !ctx.configEditor.entries().some((candidate) => candidate.options?.id === id),
    )
    if (!applied) {
      await nudgePatch(path)
      if (
        !(await waitForApplied(
          () => !ctx.configEditor.entries().some((candidate) => candidate.options?.id === id),
          6000,
        ))
      ) {
        await writePatch(path, parseDocument(text, { customTags: [JS_TAG] }))
        throw new OperationError(
          'not-applied',
          'The row was removed but the profile did not reload; restart the harness to apply it.',
          500,
        )
      }
    }
    return { id }
  })
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

/** Read the live snapshot the page renders. */
async function snapshotOf(ctx) {
  const { tools, liveAgents, toolScanError } = registeredTools(ctx)
  const toolsByName = toolsByServer(tools)
  const patchIds = await patchRowIds(ctx)
  const rows = ctx.configEditor.entries()
  const claimed = new Set()
  const claimedRowIds = new Set()
  const servers = []
  const manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
  const managerRow = rows.find((entry) => entry.options?.name === MCP_MANAGER_PACKAGE)

  // 1. The MCP manager owns the profile-configured `servers` map and every
  //    server a plugin registered at runtime. Its row carries the config while
  //    the service is unreachable; the service carries the live status.
  collectManagedServers(manager, managerRow, toolsByName, claimed, claimedRowIds, servers)

  // 2. Rows that name their own namespace: raw MCP clients, and bridge plugins
  //    that expose a `serverName` anyway.
  for (const entry of rows) {
    const moduleName = entry.options?.name
    if (moduleName !== MCP_CLIENT_PACKAGE && !isMcpProviderRow(moduleName)) continue
    const config = entry.fiber?.config ?? entry.options?.config ?? {}
    const declared =
      typeof config.serverName === 'string' && config.serverName !== '' ? config.serverName : ''
    if (declared === '' || claimed.has(declared)) continue
    claimed.add(declared)
    const rowId = String(entry.options?.id ?? entry.id ?? '')
    if (rowId !== '') claimedRowIds.add(rowId)
    servers.push(rowServer(entry, config, declared, toolsByName, patchIds))
  }

  // 3. Bridge rows that declare no namespace (the browser-use Playwright bridge,
  //    the shared MCP resources reader). Infrastructure packages are not bridge
  //    rows: they carry no namespace of their own, so pairing them would steal a
  //    namespace from the server that really owns it. A row is paired with one
  //    leftover namespace when its id ends with that namespace, or when exactly
  //    one row and exactly one namespace are left; anything ambiguous is left
  //    out rather than guessed.
  const bridges = rows.filter((entry) => {
    if (!isMcpProviderRow(entry.options?.name)) return false
    const config = entry.fiber?.config ?? entry.options?.config ?? {}
    return !(typeof config.serverName === 'string' && config.serverName !== '')
  })
  const leftoverNamespaces = [...toolsByName.keys()].filter((name) => !claimed.has(name))
  for (const namespace of leftoverNamespaces) {
    const suffixMatches = bridges.filter((entry) => {
      const rowId = String(entry.options?.id ?? entry.id ?? '')
      return (
        rowId === namespace || rowId.endsWith(`-${namespace}`) || rowId.endsWith(`_${namespace}`)
      )
    })
    const candidates = suffixMatches.length === 1 ? suffixMatches : []
    if (candidates.length === 0 && bridges.length === 1 && leftoverNamespaces.length === 1) {
      candidates.push(bridges[0])
    }
    if (candidates.length === 0) continue
    claimed.add(namespace)
    const entry = candidates[0]
    const rowId = String(entry.options?.id ?? entry.id ?? '')
    if (rowId !== '') claimedRowIds.add(rowId)
    servers.push(
      rowServer(
        entry,
        entry.fiber?.config ?? entry.options?.config ?? {},
        namespace,
        toolsByName,
        patchIds,
      ),
    )
  }

  // 4. Namespaces nobody claimed still hold tools the model can call.
  for (const [serverName, list] of toolsByName) {
    if (claimed.has(serverName)) continue
    claimed.add(serverName)
    servers.push(
      serverRecord({
        id: serverName,
        serverName,
        origin: 'tools',
        provider: '',
        rowId: '',
        editable: false,
        config: null,
        transport: '',
        target: '',
        targetWithheld: false,
        status: 'active',
        tools: list,
        envKeys: [],
        headerKeys: [],
      }),
    )
  }

  // 5. Custom MCP client plugins describe their servers on the
  //    `mcp-panel/discover` event. This runs after the rows above so a plugin
  //    cannot shadow a configured server, and before the endpoint fallback so a
  //    descriptor wins over a guessed row.
  await discoverPluginServers(ctx, claimed, claimedRowIds, servers)

  // 6. Last resort: a plugin row whose config names an `/mcp` endpoint.
  collectEndpointServers(rows, toolsByName, claimed, claimedRowIds, servers)

  servers.sort((left, right) => left.serverName.localeCompare(right.serverName))
  return {
    fetchedAt: Date.now(),
    servers,
    serverCount: servers.length,
    toolCount: servers.reduce((total, server) => total + server.toolCount, 0),
    liveAgents,
    toolScanError,
  }
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

/** Answer one page read or one mutation. */
async function handle(ctx, request) {
  if (request.method === 'GET' || request.method === 'HEAD') {
    try {
      return jsonResponse(await snapshotOf(ctx))
    } catch (error) {
      return jsonResponse({ error: messageOf(error) }, 500)
    }
  }
  if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405)

  let body
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ ok: false, error: { code: 'invalid-body', message: 'Body must be JSON.' } }, 400)
  }
  try {
    switch (body?.action) {
      case 'add':
        return jsonResponse({ ok: true, ...(await addServer(ctx, body)) })
      case 'update':
        return jsonResponse({ ok: true, ...(await updateServer(ctx, body)) })
      case 'remove':
        return jsonResponse({ ok: true, ...(await removeServer(ctx, body)) })
      default:
        return jsonResponse(
          { ok: false, error: { code: 'invalid-action', message: 'Unknown action.' } },
          400,
        )
    }
  } catch (error) {
    const status = error instanceof OperationError ? error.status : 500
    const code = error instanceof OperationError ? error.code : 'operation-failed'
    return jsonResponse({ ok: false, error: { code, message: messageOf(error) } }, status)
  }
}

/** Readable text for any thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: ROUTE_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => handle(ctx, request),
      }),
    'mcp-panel: servers route',
  )
}
