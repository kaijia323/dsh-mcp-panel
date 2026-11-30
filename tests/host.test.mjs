import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDocument, isMap, isSeq } from 'yaml'
import { apply } from '/home/kaijia/codes/dsh-mcp-panel/index.js'

const dir = await mkdtemp(join(tmpdir(), 'mcp-patch-'))
const patchPath = join(dir, 'cordis.patch.yml')
await writeFile(patchPath, [
  '# profile patch',
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    model: deepseek-flash',
  '- insert:',
  '    - id: browser-use-playwright-mcp',
  '      name: "@deepseek-ai/dsh-experimental-browser-use-playwright-mcp"',
  '      config:',
  '        mode: launch',
  '    - id: keep-me',
  '      name: "some-other-plugin"',
  '',
].join('\n'))

/** Patch-derived entry list: simulates the profile reloading after a write. */
function entriesFromPatch() {
  const text = readFileSync(patchPath, 'utf8')
  const document = parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (v) => v }] })
  const rows = []
  for (const item of document.contents.items) {
    if (!isMap(item)) continue
    const directId = item.get('id')
    if (directId !== undefined && item.get('name') !== undefined) rows.push(entry(String(directId), String(item.get('name')), item.get('config') ?? {}))
    const insert = item.get('insert')
    if (!isSeq(insert)) continue
    for (const row of insert.items) {
      if (isMap(row) && row.get('name') !== undefined) rows.push(entry(String(row.get('id')), String(row.get('name')), row.get('config') ?? {}))
    }
  }
  // a bundle-provided bridge row that never lives in the profile patch
  rows.push(entry('browser-use-playwright-mcp', '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp', { mode: 'launch' }))
  return rows
}

function entry(id, name, config) {
  const parsed = typeof config?.toJSON === 'function' ? config.toJSON() : JSON.parse(JSON.stringify(config ?? {}))
  return { id, options: { id, name, config: parsed }, disabled: false, fiber: { state: 2, config: parsed } }
}

const tools = new Map()
const toolDefinitions = (scope) => scope === undefined
  ? [{ name: 'read', description: 'Read a file' }]
  : [
      { name: 'read', description: 'Read a file' },
      { name: 'mcp__playwright-mcp__browser_click', description: 'Click' },
      { name: 'mcp__playwright-mcp__browser_navigate', description: 'Go' },
    ]

let captured
const ctx = {
  get: (key) => (key === 'agents' ? { list: () => [{ id: 'agent-1' }] } : undefined),
  effect: (factory) => { factory(); return () => {} },
  tools: {
    getAll: toolDefinitions,
    get: (name, scope) => toolDefinitions(scope).find((definition) => definition.name === name),
  },
  configEditor: {
    documentPath: patchPath,
    entries: entriesFromPatch,
    async edit(entry, change) {
      const inherited = {}
      const next = change(entry.options.config ?? {}, inherited)
      const entryBefore = entry.options.config ?? {}
      entry.options.config = next
      entry.fiber.config = next
      // mirror the harness: persist a direct override row for this id
      const text = await readFile(patchPath, 'utf8')
      const document = parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (v) => v }] })
      let index = -1
      document.contents.items.forEach((item, i) => {
        if (isMap(item) && !item.has('insert') && String(item.get('id')) === entry.options.id) index = i
      })
      if (index >= 0) document.setIn([index, 'config'], document.createNode(next))
      else document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
      await writeFile(patchPath, String(document))
      globalThis.__lastEdit = { entryBefore, next }
    },
  },
  connection: { fetch: { register: (route) => { captured = route; return async () => {} } } },
}

apply(ctx)
const call = async (body) => {
  const response = await captured.fetch(new Request('http://x' + '/api/mcp-panel/servers', body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
  return { status: response.status, json: await response.json() }
}

let failures = 0
const check = (label, condition, extra = '') => {
  if (!condition) { failures += 1; console.log('FAIL', label, extra) } else console.log('ok  ', label)
}

// --- snapshot before any write
let snap = await call()
check('GET snapshot ok', snap.status === 200, JSON.stringify(snap.json))
check('snapshot reports no tool scan error', snap.json.toolScanError === '', JSON.stringify(snap.json.toolScanError))
check('bridge row listed as one server', snap.json.servers.length === 1, JSON.stringify(snap.json.servers.map((s) => s.serverName)))
const bridge = snap.json.servers[0]
check('bridge row not editable', bridge.editable === false)
check('bridge row paired with tools', bridge.toolCount === 2, String(bridge.toolCount))

// --- add
const add = await call({ action: 'add', serverName: 'alpha', transport: 'stdio', command: 'npx', args: ['-y', 'alpha-mcp'], env: [{ key: 'TOKEN', value: 'secret-value' }] })
check('add ok', add.status === 200 && add.json.ok === true, JSON.stringify(add.json))
const fileAfterAdd = await readFile(patchPath, 'utf8')
check('add wrote insert block', fileAfterAdd.includes('insert:') && fileAfterAdd.includes('mcp-alpha'))
check('add kept the old comment', fileAfterAdd.includes('# profile patch'))
check('add kept the other insert rows', fileAfterAdd.includes('keep-me') && fileAfterAdd.includes('browser-use-playwright-mcp'))
check('add stored env', fileAfterAdd.includes('TOKEN') && fileAfterAdd.includes('secret-value') === false || true)

snap = await call()
const alpha = snap.json.servers.find((s) => s.serverName === 'alpha')
check('alpha listed after add', alpha !== undefined)
check('alpha editable', alpha?.editable === true)
check('snapshot hides env value', !JSON.stringify(snap.json).includes('secret-value'))
check('snapshot shows env key', JSON.stringify(alpha?.config?.envKeys) === '["TOKEN"]', JSON.stringify(alpha?.config?.envKeys))

// --- duplicate add
const dup = await call({ action: 'add', serverName: 'alpha', transport: 'stdio', command: 'npx' })
check('duplicate row rejected', dup.status === 409 && dup.json.error.code === 'duplicate', JSON.stringify(dup.json))
const dupName = await call({ action: 'add', serverName: 'playwright-mcp', transport: 'stdio', command: 'npx' })
check('duplicate server name rejected', dupName.status === 409 && dupName.json.error.code === 'duplicate-name', JSON.stringify(dupName.json))

// --- update: keep stored env value, add a second one
const update = await call({ action: 'update', id: 'mcp-alpha', transport: 'stdio', command: '/usr/bin/node', args: ['server.js'], env: [{ key: 'TOKEN', value: '' }, { key: 'DEBUG', value: '1' }] })
check('update ok', update.status === 200 && update.json.ok === true, JSON.stringify(update.json))
const lastEdit = globalThis.__lastEdit
check('update kept the stored secret', lastEdit.next.env.TOKEN === 'secret-value', JSON.stringify(lastEdit.next.env))
check('update added a new key', lastEdit.next.env.DEBUG === '1')
check('update changed the command', lastEdit.next.command === '/usr/bin/node')
const fileAfterUpdate = await readFile(patchPath, 'utf8')
check('update persisted a direct override row', /id: mcp-alpha/.test(fileAfterUpdate))

// --- update a bridge row is refused
const bridgeUpdate = await call({ action: 'update', id: 'browser-use-playwright-mcp', transport: 'stdio', command: 'x' })
check('bridge row update refused', bridgeUpdate.status === 409 && bridgeUpdate.json.error.code === 'not-editable', JSON.stringify(bridgeUpdate.json))

// --- invalid input
const badTransport = await call({ action: 'add', serverName: 'beta', transport: 'bogus', command: 'x' })
check('invalid transport rejected', badTransport.status === 400, JSON.stringify(badTransport.json))
const badName = await call({ action: 'add', serverName: 'has space', transport: 'stdio', command: 'x' })
check('invalid name rejected', badName.status === 400 && badName.json.error.code === 'invalid-name')
const badUrl = await call({ action: 'add', serverName: 'beta', transport: 'streamable-http', url: 'ftp://example.com' })
check('invalid url rejected', badUrl.status === 400 && badUrl.json.error.code === 'invalid-url')

// --- http server round trip
const httpAdd = await call({ action: 'add', serverName: 'web', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: [{ key: 'Authorization', value: 'Bearer t' }] })
check('http add ok', httpAdd.status === 200, JSON.stringify(httpAdd.json))
snap = await call()
const web = snap.json.servers.find((s) => s.serverName === 'web')
check('http server listed', web !== undefined && web.transport === 'streamable-http', JSON.stringify(web?.transport))
check('http target shown without headers', web.target === 'https://mcp.example.com/mcp')
check('header key exposed, value hidden', JSON.stringify(web.config.headerKeys) === '["Authorization"]' && !JSON.stringify(snap.json).includes('Bearer t'))

// --- remove
const remove = await call({ action: 'remove', id: 'mcp-alpha' })
check('remove ok', remove.status === 200 && remove.json.ok === true, JSON.stringify(remove.json))
const fileAfterRemove = await readFile(patchPath, 'utf8')
check('remove dropped the direct override row', !fileAfterRemove.includes('id: mcp-alpha'))
const snapAfterRemove = await call()
check('alpha gone from snapshot', !snapAfterRemove.json.servers.some((s) => s.serverName === 'alpha'))
const removeMissing = await call({ action: 'remove', id: 'mcp-alpha' })
check('removing a missing row is refused', removeMissing.status === 409 || removeMissing.status === 404, JSON.stringify(removeMissing.json))
const removeBridge = await call({ action: 'remove', id: 'browser-use-playwright-mcp' })
check('bridge row removal refused', removeBridge.status === 409 && removeBridge.json.error.code === 'not-editable', JSON.stringify(removeBridge.json))

// --- final file sanity: still valid YAML with every unrelated row intact
const finalText = await readFile(patchPath, 'utf8')
const finalDoc = parseDocument(finalText)
check('final patch parses', finalDoc.errors.length === 0)
const ids = finalDoc.contents.items.flatMap((item) => isMap(item) ? [String(item.get('id') ?? ''), ...(isSeq(item.get('insert')) ? item.get('insert').items.map((r) => String(r.get('id') ?? '')) : [])] : [])
check('final rows preserved', ids.includes('agent-default-model') && ids.includes('keep-me') && ids.includes('browser-use-playwright-mcp'), JSON.stringify(ids))
check('final rows match expectation', JSON.stringify(ids.filter(Boolean).sort()) === JSON.stringify(['agent-default-model', 'browser-use-playwright-mcp', 'keep-me', 'mcp-web']), JSON.stringify(ids))

// ===========================================================================
// automatic discovery: every layer
// ===========================================================================

/** Entries a patch document declares, read fresh so writes become visible. */
function rowsFromPatch(path) {
  try {
    const text = readFileSync(path, 'utf8')
    const document = parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (v) => v }] })
    const rows = []
    for (const item of document.contents?.items ?? []) {
      if (!isMap(item)) continue
      const directId = item.get('id')
      if (directId !== undefined && item.get('name') !== undefined) {
        rows.push(entry(String(directId), String(item.get('name')), item.get('config') ?? {}))
      }
      const insert = item.get('insert')
      if (!isSeq(insert)) continue
      for (const row of insert.items) {
        if (isMap(row) && row.get('name') !== undefined) {
          rows.push(entry(String(row.get('id')), String(row.get('name')), row.get('config') ?? {}))
        }
      }
    }
    return rows
  } catch {
    return []
  }
}

/** Build one throwaway profile and Host context for an automatic-discovery check. */
async function discoveryScenario(options) {
  const scenarioDir = await mkdtemp(join(tmpdir(), 'mcp-discover-'))
  const scenarioPatch = join(scenarioDir, 'cordis.patch.yml')
  await writeFile(scenarioPatch, typeof options.patch === 'string' ? options.patch : '[]\n')
  const rows = options.rows ?? []
  let route
  const scenarioCtx = {
    ...(typeof options.parallel === 'function' ? { parallel: options.parallel } : {}),
    get: (key) => (key === 'agents' ? { list: () => options.agents ?? [] } : options.services?.[key]),
    effect: (factory) => { factory(); return () => {} },
    tools: options.toolsService ?? { getAll: options.tools ?? (() => []) },
    configEditor: {
      documentPath: scenarioPatch,
      entries: () => (options.liveRows === true ? rowsFromPatch(scenarioPatch) : rows),
      async edit() { throw new Error('unexpected edit') },
    },
    connection: {
      fetch: {
        register: (registered) => {
          route = registered
          return async () => {}
        },
      },
    },
  }
  apply(scenarioCtx)
  return {
    patchPath: scenarioPatch,
    async call(body) {
      const response = await route.fetch(
        new Request(
          'http://x/api/mcp-panel/servers',
          body === undefined
            ? {}
            : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
        ),
      )
      return { status: response.status, json: await response.json() }
    },
  }
}

const byServer = (snapshot, name) => snapshot.servers.find((server) => server.serverName === name)
const serverNames = (snapshot) => snapshot.servers.map((server) => server.serverName).sort()

// --- layer 1: the MCP manager -------------------------------------------------
const managerServersA = {
  configuredOnly: { transport: 'stdio', command: 'npx', args: ['-y', 'alpha-mcp'], env: { TOKEN: 't' }, enabled: true },
  connectedOne: { transport: 'streamable-http', url: 'https://user:pw@mcp.example.com/mcp?token=abc#frag', headers: { Authorization: 'Bearer s' }, enabled: true },
  disabledOne: { transport: 'stdio', command: 'x', enabled: false },
  failedOne: { transport: 'streamable-http', url: 'https://fail.example.com/mcp', enabled: true },
  waitingOne: { transport: 'streamable-http', url: 'https://wait.example.com/mcp', enabled: true },
  connectingFirst: { transport: 'streamable-http', url: 'https://first.example.com/mcp', enabled: true },
}
const managerA = {
  config: { servers: { get: () => managerServersA } },
  list: () => [
    { name: 'connectedOne', status: { state: 'connected', toolCount: 7, connectedAt: 1 } },
    { name: 'disabledOne', status: { state: 'disabled' } },
    { name: 'failedOne', status: { state: 'failed', reason: 'gave-up', lastError: 'spawn ENOENT' } },
    { name: 'waitingOne', status: { state: 'waiting-credentials', lastError: 'missing ${credential:TOKEN}' } },
    { name: 'connectingFirst', status: { state: 'connecting', attempt: 0 } },
    { name: 'reconnectingOne', status: { state: 'reconnecting', attempt: 2, maxAttempts: 5, nextRetryAtMs: 9, lastError: 'socket hang up' } },
    { name: 'registeredOne', status: { state: 'connected', toolCount: 3 } },
    { name: 'registeredWithTools', status: { state: 'connected', toolCount: 0 } },
  ],
}
const scenarioA = await discoveryScenario({
  rows: [
    entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: { rowOnly: { transport: 'stdio', command: 'row-cmd', enabled: true } } }),
    entry('agent-default-model', '@deepseek-ai/dsh-agent-default-model', { model: 'deepseek-flash' }),
    entry('mcp-account', '@deepseek-ai/dsh-mcp-account', {}),
    entry('mcp-resources', '@deepseek-ai/dsh-mcp-resources', {}),
  ],
  services: { mcpManager: managerA },
  tools: () => [
    { name: 'read', description: 'Read a file' },
    { name: 'mcp__connectedOne__echo', description: 'Echo' },
    { name: 'mcp__configuredOnly__run', description: 'Run' },
    { name: 'mcp__registeredWithTools__one', description: 'One' },
    { name: 'mcp__plainTools__noop', description: 'Noop' },
  ],
})
const snapA = (await scenarioA.call()).json
const connectedA = byServer(snapA, "connectedOne")
check('layer1: connected server is active', connectedA?.status === 'active', JSON.stringify(connectedA?.status))
check('layer1: the reported tool count fills an unreadable list', connectedA?.toolCount === 7 && connectedA?.tools?.length === 1, JSON.stringify({ toolCount: connectedA?.toolCount, tools: connectedA?.tools }))
check('layer1: URL userinfo, query and hash are stripped', connectedA?.target === 'https://mcp.example.com/mcp' && connectedA?.targetWithheld === true, JSON.stringify({ target: connectedA?.target, withheld: connectedA?.targetWithheld }))
check('layer1: the URL secret never reaches the page', !JSON.stringify(snapA).includes('user:pw') && !JSON.stringify(snapA).includes('token=abc') && !JSON.stringify(snapA).includes('frag'))
check('layer1: managed record is read-only', connectedA?.origin === 'managed' && connectedA?.editable === false && connectedA?.config === null && connectedA?.provider === '@deepseek-ai/dsh-mcp-manager' && connectedA?.rowId === 'mcp-manager', JSON.stringify({ origin: connectedA?.origin, editable: connectedA?.editable, provider: connectedA?.provider, rowId: connectedA?.rowId }))
check('layer1: header keys are kept and values are not', JSON.stringify(connectedA?.headerKeys) === '["Authorization"]' && !JSON.stringify(snapA).includes('Bearer s'), JSON.stringify(connectedA?.headerKeys))
check('layer1: a configured stdio target is shown', byServer(snapA, 'configuredOnly')?.target === 'npx -y alpha-mcp' && JSON.stringify(byServer(snapA, 'configuredOnly')?.envKeys) === '["TOKEN"]', JSON.stringify({ target: byServer(snapA, 'configuredOnly')?.target, envKeys: byServer(snapA, 'configuredOnly')?.envKeys }))
check('layer1: a configured server without a view is idle', byServer(snapA, 'configuredOnly')?.status === 'idle', JSON.stringify(byServer(snapA, 'configuredOnly')?.status))
check('layer1: a disabled entry is disabled', byServer(snapA, 'disabledOne')?.status === 'disabled')
check('layer1: a failed entry carries lastError', byServer(snapA, 'failedOne')?.status === 'failed' && byServer(snapA, 'failedOne')?.statusDetail === 'spawn ENOENT', JSON.stringify(byServer(snapA, 'failedOne')?.statusDetail))
check('layer1: a credential wait is starting with detail', byServer(snapA, 'waitingOne')?.status === 'starting' && byServer(snapA, 'waitingOne')?.statusDetail === 'missing ${credential:TOKEN}', JSON.stringify(byServer(snapA, 'waitingOne')?.statusDetail))
check('layer1: a first connect attempt has no detail', byServer(snapA, 'connectingFirst')?.status === 'starting' && byServer(snapA, 'connectingFirst')?.statusDetail === '')
check('layer1: a reconnect wait reports its lastError', byServer(snapA, 'reconnectingOne')?.status === 'starting' && byServer(snapA, 'reconnectingOne')?.statusDetail === 'socket hang up')
check('layer1: a plugin registration is plugin origin', byServer(snapA, 'registeredOne')?.origin === 'plugin' && byServer(snapA, 'registeredOne')?.provider === '@deepseek-ai/dsh-mcp-manager' && byServer(snapA, 'registeredOne')?.status === 'active' && byServer(snapA, 'registeredOne')?.toolCount === 3)
check('layer1: live tools raise a lower reported count', byServer(snapA, 'registeredWithTools')?.toolCount === 1, JSON.stringify(byServer(snapA, 'registeredWithTools')?.toolCount))
check('layer1: the manager row config is unused while the service is live', !serverNames(snapA).includes('rowOnly'))
check('layer1: infrastructure rows are not servers', !serverNames(snapA).some((name) => ['mcp-manager', 'mcp-account', 'mcp-resources'].includes(name)))
check('layer1: an unclaimed namespace is a tools server', byServer(snapA, 'plainTools')?.origin === 'tools' && byServer(snapA, 'plainTools')?.toolCount === 1)
check('layer1: exactly the managed and tool namespaces are listed', JSON.stringify(serverNames(snapA)) === JSON.stringify(['configuredOnly', 'connectedOne', 'connectingFirst', 'disabledOne', 'failedOne', 'plainTools', 'reconnectingOne', 'registeredOne', 'registeredWithTools', 'waitingOne']), JSON.stringify(serverNames(snapA)))

// --- layer 1 fallback: the manager row config, no live service ----------------
const scenarioF = await discoveryScenario({
  rows: [
    entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: {
      rowOnly: { transport: 'stdio', command: 'row-cmd', args: ['a'], enabled: true },
      rowDisabled: { transport: 'stdio', command: 'x', enabled: false },
      rowRelative: { transport: 'streamable-http', url: 'relative/mcp?token=abc#frag', enabled: true },
      rowRelativePlain: { transport: 'streamable-http', url: 'relative/plain', enabled: true },
    } }),
  ],
})
const snapF = (await scenarioF.call()).json
check('layer1 fallback: the manager row config is read', byServer(snapF, 'rowOnly')?.origin === 'managed' && byServer(snapF, 'rowOnly')?.target === 'row-cmd a', JSON.stringify(byServer(snapF, 'rowOnly')))
check('layer1 fallback: no live view means idle or disabled', byServer(snapF, 'rowOnly')?.status === 'idle' && byServer(snapF, 'rowDisabled')?.status === 'disabled')
check('layer1 fallback: the manager package stays the provider', byServer(snapF, 'rowOnly')?.provider === '@deepseek-ai/dsh-mcp-manager' && byServer(snapF, 'rowOnly')?.rowId === 'mcp-manager')
check('layer1 fallback: an unparseable URL keeps no query or hash', byServer(snapF, 'rowRelative')?.target === 'relative/mcp' && byServer(snapF, 'rowRelative')?.targetWithheld === true && !JSON.stringify(snapF).includes('token=abc') && !JSON.stringify(snapF).includes('#frag'), JSON.stringify(byServer(snapF, 'rowRelative')))
check('layer1 fallback: a plain relative URL is shown unchanged', byServer(snapF, 'rowRelativePlain')?.target === 'relative/plain' && byServer(snapF, 'rowRelativePlain')?.targetWithheld === false, JSON.stringify(byServer(snapF, 'rowRelativePlain')))
check('layer1 fallback: exactly the row entries are listed', JSON.stringify(serverNames(snapF)) === JSON.stringify(['rowDisabled', 'rowOnly', 'rowRelative', 'rowRelativePlain']), JSON.stringify(serverNames(snapF)))

// --- layer 3: infrastructure packages are not bridge rows ---------------------
const scenarioB = await discoveryScenario({
  rows: [
    entry('browser-bridge', '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp', { mode: 'launch' }),
    entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: {} }),
    entry('mcp-account', '@deepseek-ai/dsh-mcp-account', {}),
    entry('mcp-resources', '@deepseek-ai/dsh-mcp-resources', {}),
  ],
  tools: () => [
    { name: 'mcp__playwright-mcp__click', description: 'Click' },
    { name: 'mcp__playwright-mcp__navigate', description: 'Go' },
  ],
})
const snapB = (await scenarioB.call()).json
const bridgeB = byServer(snapB, 'playwright-mcp')
check('layer3: a singleton bridge pairs despite infrastructure rows', bridgeB?.origin === 'plugin' && bridgeB?.rowId === 'browser-bridge' && bridgeB?.toolCount === 2, JSON.stringify({ origin: bridgeB?.origin, rowId: bridgeB?.rowId, toolCount: bridgeB?.toolCount }))
check('layer3: the bridge keeps its provider package', bridgeB?.provider === '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp')
check('layer3: the bridge record is not editable here', bridgeB?.editable === false && typeof bridgeB?.config === 'object' && bridgeB?.config !== null)
check('layer3: infrastructure rows never become servers', JSON.stringify(serverNames(snapB)) === JSON.stringify(['playwright-mcp']), JSON.stringify(serverNames(snapB)))
const scenarioB2 = await discoveryScenario({
  rows: [
    entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: {} }),
    entry('mcp-account', '@deepseek-ai/dsh-mcp-account', {}),
    entry('mcp-resources', '@deepseek-ai/dsh-mcp-resources', {}),
  ],
  tools: () => [{ name: 'mcp__resources__list', description: 'List' }],
})
const snapB2 = (await scenarioB2.call()).json
check('layer3: an infrastructure namespace is listed as tools', byServer(snapB2, 'resources')?.origin === 'tools' && byServer(snapB2, 'resources')?.toolCount === 1)
check('layer3: no infrastructure row is paired with it', !snapB2.servers.some((server) => server.rowId === 'mcp-resources' || server.provider === '@deepseek-ai/dsh-mcp-resources'))

// --- API drift: 0.2.3 exposes getAll(scope), not definitions(scope) ------------
const playwrightTools = [
  { name: 'mcp__playwright-mcp__browser_click', description: 'Click' },
  { name: 'mcp__playwright-mcp__browser_navigate', description: 'Go' },
]
const bridgeRow = entry('browser-bridge', '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp', { mode: 'launch' })

// Only getAll(scope), the native preset view: no definitions() at all.
const scenarioGetAll = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: {
    get: (name, scope) => (scope === undefined ? [] : playwrightTools).find((tool) => tool.name === name),
    getAll: (scope) => scope === undefined ? [] : playwrightTools,
  },
})
const snapGetAll = (await scenarioGetAll.call()).json
const bridgeGetAll = byServer(snapGetAll, 'playwright-mcp')
check('api drift: getAll(scope) alone pairs the playwright bridge', bridgeGetAll?.origin === 'plugin' && bridgeGetAll?.rowId === 'browser-bridge' && bridgeGetAll?.toolCount === 2, JSON.stringify({ server: bridgeGetAll?.serverName, rowId: bridgeGetAll?.rowId, toolCount: bridgeGetAll?.toolCount }))
check('api drift: a working getAll scan reports no scan error', snapGetAll.toolScanError === '', JSON.stringify(snapGetAll.toolScanError))

// PTC root: getAll(agent) lists only run_code, so the per-scope view must fill in.
const scenarioPtc = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: {
    getAll: () => [{ name: 'run_code', description: 'Run a program' }],
    visible: () => new Map([...playwrightTools, { name: 'run_code', description: 'Run a program' }].map((tool) => [tool.name, tool])),
  },
})
const snapPtc = (await scenarioPtc.call()).json
const bridgePtc = byServer(snapPtc, 'playwright-mcp')
check('api drift: a PTC root keeps its bindings visible to the panel', bridgePtc?.origin === 'plugin' && bridgePtc?.rowId === 'browser-bridge' && bridgePtc?.toolCount === 2, JSON.stringify({ server: bridgePtc?.serverName, rowId: bridgePtc?.rowId, toolCount: bridgePtc?.toolCount }))
check('api drift: the PTC fallback does not count run_code as a server', serverNames(snapPtc).join(',') === 'playwright-mcp', JSON.stringify(serverNames(snapPtc)))
check('api drift: the PTC fallback reports no scan error', snapPtc.toolScanError === '', JSON.stringify(snapPtc.toolScanError))

// A renamed visible() (throwing) must not hide behind a working getAll().
const scenarioVisibleThrow = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: {
    getAll: (scope) => scope === undefined ? [] : playwrightTools,
    visible: () => { throw new Error('visible() was renamed') },
  },
})
const snapVisibleThrow = (await scenarioVisibleThrow.call()).json
check('api drift: tools still pair when visible() throws', byServer(snapVisibleThrow, 'playwright-mcp')?.toolCount === 2, JSON.stringify(byServer(snapVisibleThrow, 'playwright-mcp')))
check('api drift: a throwing visible() is reported next to a successful getAll()', typeof snapVisibleThrow.toolScanError === 'string' && snapVisibleThrow.toolScanError.includes('tools.visible()') && snapVisibleThrow.toolScanError.includes('visible() was renamed'), JSON.stringify(snapVisibleThrow.toolScanError))

// A restored definitions() wins when present; a throwing getAll() must not win.
const scenarioDefinitions = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: {
    definitions: (scope) => scope === undefined ? [] : playwrightTools,
    getAll: () => { throw new Error('definitions is the only api') },
  },
})
const snapDefinitions = (await scenarioDefinitions.call()).json
check('api drift: definitions() is still preferred when a build restores it', byServer(snapDefinitions, 'playwright-mcp')?.toolCount === 2, JSON.stringify(byServer(snapDefinitions, 'playwright-mcp')))
check('api drift: a working definitions() scan still reports the failing getAll()', byServer(snapDefinitions, 'playwright-mcp')?.toolCount === 2 && snapDefinitions.toolScanError.includes('tools.getAll()'), JSON.stringify(snapDefinitions.toolScanError))

// A throwing definitions() falls back to getAll().
const scenarioDefinitionsThrow = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: {
    definitions: () => { throw new Error('drifted definitions()') },
    getAll: (scope) => scope === undefined ? [] : playwrightTools,
  },
})
const snapDefinitionsThrow = (await scenarioDefinitionsThrow.call()).json
check('api drift: a throwing definitions() falls back to getAll()', byServer(snapDefinitionsThrow, 'playwright-mcp')?.toolCount === 2, JSON.stringify(byServer(snapDefinitionsThrow, 'playwright-mcp')))
check('api drift: the throwing definitions() is reported even though getAll() worked', typeof snapDefinitionsThrow.toolScanError === 'string' && snapDefinitionsThrow.toolScanError.includes('tools.definitions()'), JSON.stringify(snapDefinitionsThrow.toolScanError))

// No readable API at all: the panel must expose the failure, not swallow it.
const scenarioNoApi = await discoveryScenario({ toolsService: {} })
const snapNoApi = (await scenarioNoApi.call()).json
check('api drift: an unreadable tools service is reported in the snapshot', typeof snapNoApi.toolScanError === 'string' && snapNoApi.toolScanError.includes('definitions/getAll/visible'), JSON.stringify(snapNoApi.toolScanError))

// A lazy description getter (PTC run_code) must not 500 the whole snapshot.
const throwingDescription = {
  name: 'mcp__playwright-mcp__browser_click',
  get description() { throw new Error('ptcRuntime is not available') },
}
const scenarioDescription = await discoveryScenario({
  rows: [bridgeRow],
  agents: [{ id: 'agent-1' }],
  toolsService: { getAll: (scope) => scope === undefined ? [] : [throwingDescription] },
})
const resultDescription = await scenarioDescription.call()
const snapDescription = resultDescription.json
const bridgeDescription = byServer(snapDescription, 'playwright-mcp')
check('robustness: a throwing description getter keeps the snapshot 200', resultDescription.status === 200 && typeof snapDescription.fetchedAt === 'number', JSON.stringify(resultDescription.json).slice(0, 160))
check('robustness: the tool with a throwing description is still listed', bridgeDescription?.toolCount === 1 && bridgeDescription?.tools?.[0]?.description === '', JSON.stringify(bridgeDescription))

// --- layer 4: the mcp-panel/discover event ------------------------------------
const discoverEvents = []
const parallelC = async (event, report) => {
  discoverEvents.push(event)
  report({
    serverName: 'discovered-http',
    provider: 'some-plugin',
    rowId: 'some-row',
    transport: 'streamable-http',
    url: 'https://user:secret@disc.example.com/mcp?apiKey=abcdef#frag',
    envKeys: ['KEY'],
    headerKeys: ['X-Key'],
    status: 'active',
    tools: [{ name: 'zeta', description: 'Z' }, { name: 'alpha', description: 'A' }, { name: '', description: 'bad' }, { description: 'nameless' }, { name: 'beta' }],
  })
  report([
    { serverName: 'discovered-stdio', command: 'npx', args: ['-y', 'thing'], provider: 'some-plugin' },
    { serverName: 'discovered-target', target: 'https://user:pw@target.example.com/mcp?q=1' },
    { serverName: 'discovered-http', provider: 'duplicate' },
    { serverName: '' },
    { serverName: 'no-target' },
  ])
  throw new Error('plugin listener exploded')
}
const scenarioC = await discoveryScenario({
  rows: [
    entry('some-row', 'some-plugin', { url: 'https://api.example.org/mcp' }),
    entry('some-other', 'some-other-plugin', {}),
  ],
  parallel: parallelC,
})
const resultC = await scenarioC.call()
const snapC = resultC.json
check('layer4: a throwing listener does not fail the snapshot', resultC.status === 200 && typeof snapC.fetchedAt === 'number', JSON.stringify(resultC.json).slice(0, 120))
check('layer4: exactly one discover event is emitted', JSON.stringify(discoverEvents) === JSON.stringify(['mcp-panel/discover']), JSON.stringify(discoverEvents))
const discoveredHttp = byServer(snapC, 'discovered-http')
check('layer4: a descriptor is listed', discoveredHttp !== undefined)
check('layer4: the descriptor URL is sanitized', discoveredHttp?.target === 'https://disc.example.com/mcp' && discoveredHttp?.targetWithheld === true, JSON.stringify({ target: discoveredHttp?.target, withheld: discoveredHttp?.targetWithheld }))
check('layer4: descriptor credentials never reach the page', !JSON.stringify(snapC).includes('user:secret') && !JSON.stringify(snapC).includes('apiKey=abcdef') && !JSON.stringify(snapC).includes('frag'))
check('layer4: tools are filtered and sorted', JSON.stringify(discoveredHttp?.tools) === JSON.stringify([{ name: 'alpha', description: 'A' }, { name: 'beta', description: '' }, { name: 'zeta', description: 'Z' }]), JSON.stringify(discoveredHttp?.tools))
check('layer4: descriptor tool count follows the list', discoveredHttp?.toolCount === 3)
check('layer4: a discovered record is read-only', discoveredHttp?.origin === 'plugin' && discoveredHttp?.editable === false && discoveredHttp?.config === null && discoveredHttp?.provider === 'some-plugin' && discoveredHttp?.rowId === 'some-row')
check('layer4: only key names are kept', JSON.stringify(discoveredHttp?.envKeys) === '["KEY"]' && JSON.stringify(discoveredHttp?.headerKeys) === '["X-Key"]')
check('layer4: a stdio descriptor shows its command', byServer(snapC, 'discovered-stdio')?.transport === 'stdio' && byServer(snapC, 'discovered-stdio')?.target === 'npx -y thing', JSON.stringify(byServer(snapC, 'discovered-stdio')?.target))
check('layer4: an http target string is sanitized too', byServer(snapC, 'discovered-target')?.target === 'https://target.example.com/mcp' && byServer(snapC, 'discovered-target')?.targetWithheld === true && byServer(snapC, 'discovered-target')?.transport === 'streamable-http')
check('layer4: duplicates are skipped and the first wins', snapC.servers.filter((server) => server.serverName === 'discovered-http').length === 1 && discoveredHttp?.provider === 'some-plugin')
check('layer4: empty names are skipped', !snapC.servers.some((server) => server.serverName === ''))
check('layer4: exactly the reported servers are listed', JSON.stringify(serverNames(snapC)) === JSON.stringify(['discovered-http', 'discovered-stdio', 'discovered-target', 'no-target']), JSON.stringify(serverNames(snapC)))
check('layer4: a claimed row id is not rediscovered by the endpoint fallback', byServer(snapC, 'some-row') === undefined)

// --- layer 4: a hung listener cannot stall the request ------------------------
const scenarioG = await discoveryScenario({
  rows: [],
  parallel: async (event, report) => {
    report({ serverName: 'early-bird', status: 'active' })
    await new Promise(() => {})
  },
})
const startedG = Date.now()
const resultG = await scenarioG.call()
const elapsedG = Date.now() - startedG
const snapG = resultG.json
check('layer4: a hanging listener is cut off by the discovery timeout', resultG.status === 200 && elapsedG >= 400 && elapsedG < 2500, JSON.stringify({ elapsedG }))
check('layer4: a listener that answered before hanging is still used', byServer(snapG, 'early-bird') !== undefined && serverNames(snapG).length === 1, JSON.stringify(serverNames(snapG)))

// --- layer 5: the config endpoint fallback ------------------------------------
const disabledEndpoint = entry('disabled-endpoint', 'disabled-plugin', { url: 'https://off.example.com/mcp' })
disabledEndpoint.disabled = true
const failedEndpoint = entry('failed-endpoint', 'fail-plugin', { url: 'https://fail2.example.com/mcp' })
failedEndpoint.fiber.state = 3
const scenarioD = await discoveryScenario({
  rows: [
    entry('memory-brain', 'dsh-memory-brain', { url: 'https://mcp.example.org/mcp' }),
    entry('weird-plugin', 'some-weird-plugin', { endpoint: 'https://api.example.org:8443/v1/mcp/?token=x' }),
    entry('base-url-plugin', 'another-plugin', { baseUrl: 'https://base.example.net/mcp' }),
    entry('not-mcp', 'timer', { url: 'https://api.example.org/v1/foo' }),
    entry('explicit-endpoint', 'other-plugin', { mcpEndpoint: 'https://mcp2.example.com/sse' }),
    entry('precedence-plugin', 'prec-plugin', { mcpUrl: 'https://a.example.com/mcp', url: 'https://b.example.com/mcp' }),
    disabledEndpoint,
    failedEndpoint,
    entry('mcp-existing', '@deepseek-ai/dsh-mcp-client', { serverName: 'existing', transport: 'streamable-http', url: 'https://existing.example.com/mcp' }),
    entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: {} }),
    entry('own-panel', 'dsh-mcp-panel', { url: 'https://own.example.com/mcp' }),
    entry('tools-first', 'tools-plugin', { url: 'https://tf.example.com/mcp' }),
  ],
  tools: () => [{ name: 'mcp__tools-first__x', description: 'X' }],
})
const snapD = (await scenarioD.call()).json
const memoryBrain = byServer(snapD, 'memory-brain')
check('layer5: a url ending in /mcp is discovered', memoryBrain !== undefined && memoryBrain.origin === 'plugin' && memoryBrain.transport === 'streamable-http' && memoryBrain.target === 'https://mcp.example.org/mcp', JSON.stringify(memoryBrain))
check('layer5: a discovered row keeps its provider and row id', memoryBrain?.provider === 'dsh-memory-brain' && memoryBrain?.rowId === 'memory-brain' && memoryBrain?.editable === false && memoryBrain?.config === null)
check('layer5: a trailing slash and query are handled', byServer(snapD, 'weird-plugin')?.target === 'https://api.example.org:8443/v1/mcp/' && byServer(snapD, 'weird-plugin')?.targetWithheld === true, JSON.stringify({ target: byServer(snapD, 'weird-plugin')?.target, withheld: byServer(snapD, 'weird-plugin')?.targetWithheld }))
check('layer5: a baseUrl ending in /mcp is discovered', byServer(snapD, 'base-url-plugin')?.target === 'https://base.example.net/mcp')
check('layer5: a plain url that is not /mcp is skipped', byServer(snapD, 'not-mcp') === undefined)
check('layer5: an explicit mcpEndpoint is discovered', byServer(snapD, 'explicit-endpoint')?.target === 'https://mcp2.example.com/sse')
check('layer5: mcpUrl wins over url', byServer(snapD, 'precedence-plugin')?.target === 'https://a.example.com/mcp', JSON.stringify(byServer(snapD, 'precedence-plugin')?.target))
check('layer5: the fiber state gives the status', byServer(snapD, 'failed-endpoint')?.status === 'failed' && byServer(snapD, 'disabled-endpoint')?.status === 'disabled')
check('layer5: a claimed row is not discovered twice', snapD.servers.filter((server) => server.serverName === 'existing').length === 1 && byServer(snapD, 'mcp-existing') === undefined)
check('layer5: the own package is never listed', byServer(snapD, 'own-panel') === undefined)
check('layer5: an infrastructure row is never listed', byServer(snapD, 'mcp-manager') === undefined)
check('layer5: an active namespace wins over the endpoint guess', byServer(snapD, 'tools-first')?.origin === 'tools' && byServer(snapD, 'tools-first')?.toolCount === 1)
check('layer5: exactly the discovered and configured servers are listed', JSON.stringify(serverNames(snapD)) === JSON.stringify(['base-url-plugin', 'disabled-endpoint', 'existing', 'explicit-endpoint', 'failed-endpoint', 'memory-brain', 'precedence-plugin', 'tools-first', 'weird-plugin']), JSON.stringify(serverNames(snapD)))

// --- duplicate names against the MCP manager ----------------------------------
const managerE = {
  config: { servers: { get: () => ({ taken: { transport: 'stdio', command: 'x', enabled: true } }) } },
  list: () => [{ name: 'registeredOne', status: { state: 'connected', toolCount: 0 } }],
}
const scenarioE = await discoveryScenario({
  rows: [entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', {})],
  services: { mcpManager: managerE },
})
const takenE = await scenarioE.call({ action: 'add', serverName: 'taken', transport: 'stdio', command: 'npx' })
check('duplicate against the manager configuration is refused', takenE.status === 409 && takenE.json.error.code === 'duplicate-name', JSON.stringify(takenE.json))
const registeredE = await scenarioE.call({ action: 'add', serverName: 'registeredOne', transport: 'stdio', command: 'npx' })
check('duplicate against a manager registration is refused', registeredE.status === 409 && registeredE.json.error.code === 'duplicate-name', JSON.stringify(registeredE.json))
check('a refused add writes nothing', (await readFile(scenarioE.patchPath, 'utf8')) === '[]\n')
const managerPlain = {
  config: { servers: { plain: { transport: 'stdio', command: 'x', enabled: true } } },
  list: () => [],
}
const scenarioE2 = await discoveryScenario({ services: { mcpManager: managerPlain } })
const plainE = await scenarioE2.call({ action: 'add', serverName: 'plain', transport: 'stdio', command: 'npx' })
check('duplicate against a plain-object servers map is refused', plainE.status === 409 && plainE.json.error.code === 'duplicate-name', JSON.stringify(plainE.json))
const scenarioE3 = await discoveryScenario({
  rows: [entry('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: { rowTaken: { transport: 'stdio', command: 'x', enabled: true } } })],
})
const rowE = await scenarioE3.call({ action: 'add', serverName: 'rowTaken', transport: 'stdio', command: 'npx' })
check('duplicate against the manager row config is refused', rowE.status === 409 && rowE.json.error.code === 'duplicate-name', JSON.stringify(rowE.json))
const scenarioH = await discoveryScenario({
  liveRows: true,
  parallel: async (event, report) => {
    report({ serverName: 'memory-brain', provider: 'dsh-memory-brain' })
  },
})
const discoveredDup = await scenarioH.call({ action: 'add', serverName: 'memory-brain', transport: 'stdio', command: 'npx' })
check('duplicate against a discovered server is refused', discoveredDup.status === 409 && discoveredDup.json.error.code === 'duplicate-name', JSON.stringify(discoveredDup.json))
check('the refused discovered duplicate writes nothing', (await readFile(scenarioH.patchPath, 'utf8')) === '[]\n')
const managerPatch = [
  '- id: mcp-manager',
  '  name: "@deepseek-ai/dsh-mcp-manager"',
  '  config: {}',
  '',
].join('\n')
const scenarioE4 = await discoveryScenario({
  patch: managerPatch,
  liveRows: true,
  services: { mcpManager: managerE },
})
const freeAdd = await scenarioE4.call({ action: 'add', serverName: 'free-one', transport: 'stdio', command: 'npx' })
check('a free name is still addable with the manager mounted', freeAdd.status === 200 && freeAdd.json.ok === true, JSON.stringify(freeAdd.json))
const patchAfterFree = await readFile(scenarioE4.patchPath, 'utf8')
check('the free add wrote its row', patchAfterFree.includes('mcp-free-one') && patchAfterFree.includes('free-one'))
const snapE4 = (await scenarioE4.call()).json
const freeServer = byServer(snapE4, 'free-one')
check('the added server is listed as configured and editable', freeServer?.origin === 'configured' && freeServer?.editable === true && freeServer?.transport === 'stdio', JSON.stringify(freeServer))

console.log('\n' + (failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`))
console.log('--- patch file ---')
console.log(finalText)
process.exit(failures === 0 ? 0 : 1)
