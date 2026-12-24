import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { supportedDshVersions } from './compat.mjs'
import {
  waitForHostReady,
  stopHost,
  finishFixture,
  redactHostLog,
  hasUpgradeHistory,
} from './host-compat-readiness.mjs'

const [version, archivePath, adapterId = 'compat-pi'] = process.argv.slice(2)
const upgradeTo = process.argv[5]
if (upgradeTo)
  assert.ok(upgradeTo !== version && supportedDshVersions.includes(upgradeTo))
assert.ok(['compat-pi', 'llm-pi-ai'].includes(adapterId))
if (!supportedDshVersions.includes(version) || !archivePath)
  throw new Error(
    'Usage: node scripts/test-host-compat.mjs <DSH version> <archive>',
  )
const archive = await realpath(archivePath)
const fixture = await mkdtemp(join(tmpdir(), 'dsh-gpt-host-'))
const catalogKey = 'catalog-fixture-key'
const openaiKey = `openai-${randomUUID()}`
const sessionTitle = `Upgrade ${randomUUID().slice(0, 8)}`
const env = {
  PATH: process.env.PATH,
  USER: process.env.USER,
  DSH_HOME: join(fixture, 'profile'),
  DSH_AGENTS_HOME: join(fixture, 'agents'),
  npm_config_cache: process.env.npm_config_cache ?? join(fixture, 'npm-cache'),
  npm_config_registry:
    process.env.npm_config_registry ?? 'https://registry.npmjs.org/',
  DSH_GPT_GATEWAY_TEST_KEY: `gateway-${randomUUID()}`,
  NODE_OPTIONS: '--experimental-import-meta-resolve',
}
const run = (command, args, cwd = fixture) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: args[0] === '--version' ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    timeout: 300000,
  })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`${command} exited with ${result.signal ?? result.status}`)
  return result.stdout?.toString().trim()
}
async function verifyModels(url, invoke, restored = false) {
  const browser = await chromium.launch({
    executablePath: process.env.DSH_COMPAT_CHROMIUM,
  })
  const page = await browser.newPage({ locale: 'en-US' })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    page.setDefaultTimeout(12000)
    const response = await page.goto(url.href)
    assert.ok(
      response?.ok(),
      `Browser navigation returned ${response?.status()}`,
    )
    const preview = page.getByRole('dialog', { name: 'Preview Notice' })
    const account = page.getByRole('button', { name: 'Account menu' })
    // The fixture already has a usable provider, so credential onboarding is
    // skipped. A fresh browser still needs to acknowledge the preview notice.
    if (!restored)
      await preview.getByRole('button', { name: 'Continue' }).click()
    await preview.waitFor({ state: 'hidden' })
    const submit = async (marker) => {
      const editor = page
        .locator(
          '[data-composer-card] [contenteditable=true], [data-composer-card] textarea',
        )
        .first()
      await editor.fill(marker)
      await editor.press('Enter')
      await page.getByText(marker, { exact: true }).last().waitFor()
      await page.getByText(`Reply ${marker}`, { exact: true }).waitFor()
      const request = wireRequests.findLast(
        ({ payload }) =>
          payload.tools?.length &&
          JSON.stringify(payload.input)?.includes(marker),
      )
      assert.equal(request?.payload.model, 'gpt-5.4')
      assert.equal(request.payload.reasoning?.effort, 'low')
      assert.ok(request.openaiAuth, 'Expected the saved OpenAI credential')
      if (restored)
        assert.ok(
          hasUpgradeHistory(request.payload.input),
          'Missing or out-of-order upgrade messages',
        )
    }
    if (restored) {
      await page.getByText(sessionTitle, { exact: true }).click()
      await page.getByText('upgrade-before', { exact: true }).first().waitFor()
      await page
        .getByRole('button', { name: /GPT compatibility fixture.*low/i })
        .waitFor()
      await submit('upgrade-after')
      return
    }
    await account.press('Enter')
    const settingsItem = page.getByRole('menuitem', {
      name: 'Settings',
      exact: true,
    })
    try {
      await settingsItem.click()
    } catch (error) {
      const state = await page.evaluate(() => ({
        accountExpanded: document
          .querySelector('button[aria-label="Account menu"]')
          ?.getAttribute('aria-expanded'),
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map(
          (node) =>
            node.getAttribute('aria-label') ??
            node.querySelector('h2')?.textContent,
        ),
        menus: [...document.querySelectorAll('[role="menuitem"]')].map((node) =>
          node.textContent?.trim(),
        ),
      }))
      throw new Error(
        `${error.message}\nBrowser shell: ${JSON.stringify(state)}`,
      )
    }
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await settings.getByRole('button', { name: 'Models', exact: true }).click()
    const gatewayProvider = settings
      .getByRole('button', { name: /^Edit gateway-fixture$/i })
      .locator('xpath=ancestor::li[1]')
    const adaptation = gatewayProvider.getByRole('region', {
      name: 'GPT model adaptation',
      exact: true,
    })
    const confirmedAction = async (method, control, confirm) => {
      if (confirm)
        page.once('dialog', async (dialog) => {
          assert.equal(dialog.type(), 'confirm')
          assert.match(
            dialog.message(),
            /custom reasoning settings may be overwritten/,
          )
          await dialog.accept()
        })
      const reply = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/gptModels/${method}`,
      )
      await control.click()
      const response = await reply
      const envelope = await response.json()
      assert.equal(response.ok(), true)
      assert.equal(envelope.result?.ok, true, JSON.stringify(envelope.result))
    }
    await confirmedAction(
      'refresh',
      adaptation.getByRole('button', { name: 'Sync now', exact: true }),
      true,
    )
    const automatic = adaptation.getByRole('switch', {
      name: 'Automatic GPT adaptation',
      exact: true,
    })
    await confirmedAction('configure', automatic, false)
    await adaptation
      .getByRole('button', { name: 'Sync now', exact: true })
      .waitFor({ state: 'hidden' })
    assert.equal(await automatic.getAttribute('aria-checked'), 'false')
    await confirmedAction('configure', automatic, true)
    await adaptation
      .getByRole('button', { name: 'Sync now', exact: true })
      .waitFor({ state: 'visible' })
    assert.equal(await automatic.getAttribute('aria-checked'), 'true')
    await gatewayProvider
      .getByRole('button', { name: /^Edit gateway-fixture$/i })
      .click()
    const picker = page.getByRole('dialog', { name: 'Choose models' })
    await settings
      .getByRole('button', { name: 'Fetch available models', exact: true })
      .click()
    await picker
      .getByRole('checkbox', { name: 'gpt-5.4', exact: true })
      .waitFor()
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click()
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click()
    if (adapterId === 'compat-pi') {
      await settings
        .getByRole('button', { name: 'Add model provider', exact: true })
        .click()
      await settings
        .getByRole('combobox', { name: 'Provider', exact: true })
        .selectOption('anthropic')
      await settings.getByLabel('API key', { exact: true }).fill(catalogKey)
      await settings.getByRole('button', { name: 'Apply', exact: true }).click()
      await settings
        .getByRole('button', { name: /^Edit anthropic$/i })
        .waitFor()
    }
    const panel = settings.locator('li').filter({
      has: page.getByText(/^openai$/i),
    })
    const openEditor = async () => {
      await panel.getByRole('button', { name: /^Edit openai$/i }).click()
      const toggle = panel.getByRole('button', {
        name: 'Advanced settings',
        exact: true,
      })
      if ((await toggle.getAttribute('aria-expanded')) === 'false')
        await toggle.click()
    }
    await openEditor()
    const preset = () =>
      panel.getByRole('combobox', { name: 'Context window 1' })
    const expand = async () => {
      const advanced = panel.getByRole('button', { name: 'Model options 1' })
      if ((await advanced.getAttribute('aria-expanded')) !== 'true')
        await advanced.click()
      await preset().waitFor({ state: 'visible' })
    }
    await panel.getByRole('button', { name: 'Add model', exact: true }).click()
    await panel.getByRole('textbox', { name: 'Model ID 1' }).fill('gpt-5.4')
    await panel
      .getByRole('textbox', { name: 'Display name 1' })
      .fill('GPT compatibility fixture')
    {
      await panel
        .getByRole('button', { name: 'Add model', exact: true })
        .click()
      await panel.getByRole('textbox', { name: 'Model ID 2' }).fill('gpt-5.5')
      await panel
        .getByRole('textbox', { name: 'Display name 2' })
        .fill('GPT reasoning fixture B')
      await panel
        .getByLabel('Base URL', { exact: true })
        .fill(
          upgradeTo
            ? `http://127.0.0.1:${upstream.address().port}/v1`
            : 'http://127.0.0.1:1/v1',
        )
      await panel.getByLabel('API key', { exact: true }).fill(openaiKey)
    }
    await expand()
    assert.deepEqual(await preset().locator('option').allTextContents(), [
      'Default',
      '516K',
      '1M',
      'Custom',
    ])
    {
      assert.equal(await preset().inputValue(), 'default')
      await preset().press('5')
      assert.equal(await preset().inputValue(), '516k')
      await panel
        .getByRole('button', { name: 'Apply', exact: true })
        .press('Enter')
      await page
        .getByRole('status')
        .getByText(/^Saved openai\.$/i)
        .waitFor()
      await openEditor()
      await expand()
      assert.equal(await preset().inputValue(), '516k')
      for (const choice of ['1m', 'custom', 'default', '516k']) {
        await preset().selectOption(choice)
        if (choice === 'custom')
          await panel
            .getByRole('textbox', {
              name: 'Context window 1 custom value',
              exact: true,
            })
            .fill('750K')
        await panel.getByRole('button', { name: 'Apply', exact: true }).click()
        await page
          .getByRole('status')
          .getByText(/^Saved openai\.$/i)
          .waitFor()
        await openEditor()
        await expand()
        assert.equal(await preset().inputValue(), choice)
        if (choice === 'custom') {
          const status = await invoke('status', { provider: 'openai' })
          assert.equal(status.contextWindows['gpt-5.4'].effectiveTokens, 750000)
        }
      }
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.setViewportSize({ width: 390, height: 844 })
      await preset().scrollIntoViewIfNeeded()
      const bounds = await preset().boundingBox()
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390)
      await mkdir('.generated/compat-evidence', { recursive: true })
      await page.screenshot({
        path: `.generated/compat-evidence/${version}-${adapterId}-models.png`,
      })
      await page.emulateMedia({ colorScheme: 'light' })
      await page.setViewportSize({ width: 1280, height: 800 })
      {
        await page.keyboard.press('Escape')
        await settings.waitFor({ state: 'hidden' })
        const composer = page.locator('[data-composer-card]')
        const trigger = composer.getByRole('button', {
          name: /^Select model(?:,|$)/,
        })
        // The Host opens its first session after the workspace feed settles.
        // Clicking New session before that would cancel the startup navigation.
        await trigger.waitFor({ state: 'visible', timeout: 30000 })
        const choose = async (label) => {
          await page.getByRole('menu').first().waitFor({ state: 'hidden' })
          await trigger.click()
          await page.getByRole('menu').first().waitFor()
          const models = page.getByRole('menuitem', { name: /^Model(?:\s|$)/ })
          if (await models.count()) await models.click()
          await page.getByRole('menuitemradio', { name: label }).click()
        }
        const effort = async (label) => {
          await page.getByRole('menu').first().waitFor({ state: 'hidden' })
          await trigger.click()
          await page.getByRole('menu').first().waitFor()
          await page.getByRole('menuitem', { name: /^Effort(?:\s|$)/ }).click()
          await page.getByRole('menuitemradio', { name: label }).click()
        }
        await choose(/GPT compatibility fixture/)
        if (
          !(await trigger.getAttribute('aria-label'))?.includes(
            'GPT compatibility fixture',
          )
        )
          await page
            .getByRole('button', {
              name: /Select model, current GPT compatibility fixture/,
            })
            .waitFor()
        await effort(/^ultra(?:\s|$)/i)
        await page
          .getByRole('button', { name: /GPT compatibility fixture.*ultra/i })
          .waitFor()
        await choose(/GPT reasoning fixture B/)
        await page
          .getByRole('button', { name: /GPT reasoning fixture B.*ultra/i })
          .waitFor()
        await effort(/^low(?:\s|$)/i)
        await page
          .getByRole('button', { name: /GPT reasoning fixture B.*low/i })
          .waitFor()
        await choose(/GPT compatibility fixture/)
        await page
          .getByRole('button', { name: /GPT compatibility fixture.*low/i })
          .waitFor()
        if (upgradeTo) {
          await submit('upgrade-before')
          await page.getByText(sessionTitle, { exact: true }).first().waitFor()
        }
        return '516K persisted and latest effort followed both model switches'
      }
    }
  } catch (error) {
    await mkdir('.generated/compat-evidence', { recursive: true })
    await page
      .screenshot({
        path: `.generated/compat-evidence/${version}-${adapterId}-failure.png`,
        timeout: 3000,
      })
      .catch(() => {})
    const menuState = await page
      .evaluate(() => ({
        model: document
          .querySelector(
            '[data-composer-card] button[aria-label^="Select model"]',
          )
          ?.getAttribute('aria-label'),
        menus: [...document.querySelectorAll('[role="menu"]')].map((node) =>
          node.textContent?.slice(0, 300),
        ),
      }))
      .catch(() => null)
    const visible = await page
      .locator('body')
      .innerText({ timeout: 2000 })
      .catch(() => '')
    throw new Error(
      `${error.message}\nMenu: ${JSON.stringify(menuState)}\nBrowser errors: ${errors.join('\n')}\nPage: ${visible.slice(-6000)}`,
      { cause: error },
    )
  } finally {
    await browser.close()
  }
}
let primaryFailure, successMessage
let host
let exited
let output = ''
let modelRequests = 0
const wireRequests = []
const upstream = createServer(async (request, response) => {
  if (request.url === '/v1/models') {
    modelRequests++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }))
    return
  }
  if (!['/v1/responses', '/v1/chat/completions'].includes(request.url)) {
    response.writeHead(404).end()
    return
  }
  let body = ''
  for await (const chunk of request) body += chunk
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    response.writeHead(400).end()
    return
  }
  wireRequests.push({
    path: request.url,
    payload,
    openaiAuth: request.headers.authorization === `Bearer ${openaiKey}`,
    gatewayAuth:
      request.headers.authorization ===
      `Bearer ${env.DSH_GPT_GATEWAY_TEST_KEY}`,
  })
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`)
  if (request.url === '/v1/responses') {
    const input = JSON.stringify(payload.input) ?? ''
    const text = !upgradeTo
      ? 'OK'
      : !payload.tools?.length
        ? sessionTitle
        : input.includes('upgrade-after')
          ? 'Reply upgrade-after'
          : input.includes('upgrade-before')
            ? 'Reply upgrade-before'
            : 'OK'
    const part = { type: 'output_text', text, annotations: [] }
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [part],
    }
    const completion = {
      id: 'resp_1',
      status: 'completed',
      model: payload.model,
      service_tier: 'priority',
      output: [message],
    }
    send({ type: 'response.created', response: { ...completion, output: [] } })
    send({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...message, content: [] },
    })
    send({
      type: 'response.content_part.added',
      output_index: 0,
      content_index: 0,
      part: { ...part, text: '' },
    })
    send({
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      delta: text,
    })
    send({ type: 'response.output_item.done', output_index: 0, item: message })
    send({ type: 'response.completed', response: completion })
    response.end()
    return
  }
  const continuing = payload.messages.some(({ role }) => role === 'tool')
  const delta = continuing
    ? { role: 'assistant', content: 'OK' }
    : {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_fixture',
            type: 'function',
            function: { name: 'fixture', arguments: '{}' },
          },
        ],
      }
  const chunk = {
    id: 'chat_1',
    object: 'chat.completion.chunk',
    model: payload.model,
  }
  send({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })
  send({
    ...chunk,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: continuing ? 'stop' : 'tool_calls',
      },
    ],
  })
  response.end('data: [DONE]\n\n')
})
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`
  const hostRoot = fixture
  const installHost = (release) =>
    run('npm', [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      `--registry=${env.npm_config_registry}`,
      `@deepseek-ai/dsh@${release}`,
    ])
  installHost(version)
  const dsh = join(hostRoot, 'node_modules', '.bin', 'dsh')
  assert.equal(run(dsh, ['--version']), version)
  run(dsh, [
    'plugin',
    '--profile',
    'web',
    'add',
    archive,
    `--registry=${env.npm_config_registry}`,
    '--store-dir',
    join(fixture, 'store'),
  ])
  const codexHome = join(fixture, 'codex')
  const patch = join(env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')
  const { parse, stringify } = createRequire(
    join(hostRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  )('yaml')
  const source = await readFile(patch, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '[]'
    throw error
  })
  const persisted = parse(source) ?? []
  assert.ok(Array.isArray(persisted))
  await mkdir(codexHome)
  const chatProfile = () => ({
    api: 'openai-completions',
    baseURL: upstreamUrl,
    apiKeyEnv: 'DSH_GPT_GATEWAY_TEST_KEY',
    models: [{ id: 'gpt-5.4', reasoningEfforts: { high: 'high' } }],
  })
  const updates = [
    {
      id: 'gpt-adapter',
      config: {
        routes: {
          'gateway-fixture': { enabled: true },
          'completions-fixture': { enabled: true },
          'completions-default-fixture': { enabled: true },
          openai: { enabled: true },
        },
        codexCompatibility: { enabled: true, codexHome },
      },
    },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          'gateway-fixture': {
            api: 'openai-responses',
            baseURL: upstreamUrl,
            apiKeyEnv: 'DSH_GPT_GATEWAY_TEST_KEY',
            models: [
              {
                id: 'gpt-5.4',
                name: 'Gateway reasoning fixture',
                reasoningEfforts: {
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                },
              },
            ],
          },
          'completions-fixture': {
            ...chatProfile(),
            compat: {
              supportsDeveloperRole: true,
              requiresToolsWithToolHistory: true,
            },
          },
        },
      },
    },
    // Both isolated hosts need a real conversation without relying on XDG directories.
    { id: 'workspace-controller', config: { documentsDirectory: fixture } },
  ]
  const nativeUpdate = updates.find((entry) => entry.id === 'llm-pi-ai')
  const nativeConfig = nativeUpdate.config
  nativeConfig.providers.openai = { api: 'openai-responses', models: [] }
  const legacyOverride = { 'gpt-5.5': { name: 'Legacy Codex model' } }
  nativeConfig.providers['openai-codex'] = { modelOverrides: legacyOverride }
  nativeConfig.providers['completions-default-fixture'] = chatProfile()
  const additions = []
  if (adapterId !== 'llm-pi-ai') {
    nativeUpdate.disabled = true
    delete nativeUpdate.config
    additions.push({
      id: adapterId,
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: nativeConfig,
    })
  }
  const profile = nativeConfig.providers['gateway-fixture']
  delete nativeConfig.providers['gateway-fixture']
  additions.push({
    id: 'fixture-provider-row',
    name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider: 'gateway-fixture', ...profile },
  })
  const wireFixture = join(env.DSH_HOME, 'profiles', 'web', 'host-wire.mjs')
  await copyFile(
    new URL('../tests/fixtures/host-wire.mjs', import.meta.url),
    wireFixture,
  )
  additions.push({ name: wireFixture, id: 'host-wire-fixture' })
  persisted.push({ insert: additions })
  // Writable profile settings are required here: command-line --patch overlays
  // deliberately prohibit the same configuration writes the UI exercises.
  for (const update of updates) {
    const index = persisted.findIndex((entry) => entry.id === update.id)
    if (index < 0) persisted.push(update)
    else
      persisted[index] = {
        ...persisted[index],
        ...update,
        config: { ...persisted[index].config, ...update.config },
      }
  }
  await writeFile(patch, stringify(persisted))
  const startHost = async () => {
    const offset = wireRequests.length
    output = ''
    host = spawn(
      dsh,
      ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
      { cwd: fixture, env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    exited = once(host, 'exit')
    const capture = (chunk) => (output = (output + chunk).slice(-16000))
    host.stdout.on('data', capture)
    host.stderr.on('data', capture)
    const result = await waitForHostReady(host)
    const probes = wireRequests.slice(offset)
    assert.equal(probes.length, 5)
    assert.ok(
      probes.every((r) => r.gatewayAuth),
      'Expected gateway credentials on all startup requests',
    )
    if (result.url.hostname !== '127.0.0.1')
      throw new Error('Expected a loopback DSH listener')
    return result
  }
  const { url: initialUrl, wire } = await startHost()
  let url = initialUrl
  const { plugin: pluginSdk, native: nativeSdk, diagnostic } = wire
  assert.deepEqual(pluginSdk, nativeSdk)
  console.log(
    `pi-ai: plugin ${pluginSdk.version} (${pluginSdk.url}), native ${nativeSdk.version} (${nativeSdk.url})`,
  )
  assert.deepEqual(
    wireRequests.map(({ path }) => path),
    ['/v1/responses', ...Array(4).fill('/v1/chat/completions')],
  )
  const [responses, chat, continued, defaultChat, defaultContinued] =
    wireRequests.map(({ payload }) => payload)
  assert.equal(responses.reasoning?.effort, 'high')
  assert.equal(responses.service_tier, 'priority')
  assert.equal(responses.tools[0].strict, false)
  const verifyChat = (first, followup, systemRole) => {
    assert.equal(first.tools[0].function.name, 'fixture')
    for (const request of [first, followup]) {
      assert.equal(request.messages[0].role, systemRole)
      assert.equal(request.reasoning_effort, 'high')
    }
    assert.ok(
      followup.messages.some(
        ({ role, tool_call_id }) =>
          role === 'tool' && tool_call_id === 'call_fixture',
      ),
    )
  }
  verifyChat(chat, continued, 'developer')
  assert.deepEqual(continued.tools, [])
  verifyChat(defaultChat, defaultContinued, 'system')
  assert.equal(Object.hasOwn(defaultContinued, 'tools'), false)
  assert.match(diagnostic, /gpt-5\.5/)
  const login = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  let cookie = login.headers.get('set-cookie')?.split(';')[0]
  if (login.status !== 303 || !cookie)
    throw new Error(`DSH browser login returned ${login.status}`)
  const page = await fetch(url.origin, {
    headers: { cookie },
    signal: AbortSignal.timeout(10000),
  })
  if (!page.ok || !(await page.text()).includes('dsh-gpt-adapter'))
    throw new Error('DSH did not include the plugin in the web boot graph')
  const invoke = async (name, args = {}) => {
    const method = `gptModels/${name}`
    const rpcId = randomUUID()
    const rpc = await fetch(new URL(`/api/${method}`, url), {
      method: 'POST',
      headers: {
        cookie,
        origin: url.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args },
      }),
      signal: AbortSignal.timeout(20000),
    })
    assert.equal(rpc.ok, true, `${method}: HTTP ${rpc.status}`)
    const response = await rpc.json()
    assert.equal(response.rpcId, rpcId)
    assert.equal(response.result?.ok, true, JSON.stringify(response.result))
    return response.result.value
  }
  assert.equal((await invoke('codexStatus')).enabled, true)
  const provider = 'gateway-fixture'
  const address = (await invoke('providerAddresses')).find(
    (entry) => entry.provider === provider,
  )
  assert.deepEqual(address, {
    provider,
    settingsNs: 'fixture-provider-row',
    settingsPath: [],
    discoveryNs: adapterId,
  })
  assert.deepEqual(
    (await invoke('providerAddresses')).find(
      (entry) => entry.provider === 'anthropic',
    ),
    {
      provider: 'anthropic',
      settingsNs: adapterId,
      settingsPath: ['providers', 'anthropic'],
    },
  )
  // Exercise SRC dispatch, including the optional parameter omitted by older
  // callers. Direct Service calls do not check the JavaScript Remote signature.
  await invoke('configure', { provider, enabled: false })
  await invoke('configure', {
    provider,
    enabled: true,
    overwriteReasoning: false,
  })
  await invoke('refresh', { provider })
  assert.deepEqual(
    JSON.parse((await invoke('status', { provider })).options.overridesJSON),
    {},
  )
  const requestsBeforeRefresh = modelRequests
  await invoke('refresh', { provider, overwriteReasoning: true })
  assert.ok(modelRequests > requestsBeforeRefresh)
  let status = await invoke('status', { provider })
  assert.equal(status.enabled, true)
  assert.deepEqual(JSON.parse(status.options.overridesJSON)['gpt-5.4'], {
    reasoningMode: 'auto',
  })
  assert.deepEqual(
    status.capabilities['gpt-5.4'].reasoning.choices.map((choice) => choice.id),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  )
  await invoke('configure', {
    provider,
    enabled: false,
    overwriteReasoning: false,
  })
  await invoke('configure', {
    provider,
    enabled: true,
    overwriteReasoning: true,
  })
  status = await invoke('status', { provider })
  assert.equal(status.enabled, true)
  assert.deepEqual(JSON.parse(status.options.overridesJSON)['gpt-5.4'], {
    reasoningMode: 'auto',
  })
  assert.deepEqual(
    status.capabilities['gpt-5.4'].reasoning.choices.map((choice) => choice.id),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  )
  assert.ok(status.models.some((model) => model.id === 'gpt-5.4'))
  const browserResult = await verifyModels(url, invoke)
  await stopHost(host, exited)
  if (upgradeTo) {
    // Keep the existing profile, credentials, plugin and session data intact.
    installHost(upgradeTo)
    assert.equal(run(dsh, ['--version']), upgradeTo)
  }
  const restarted = await startHost()
  assert.deepEqual(restarted.wire.plugin, restarted.wire.native)
  url = restarted.url
  const restartLogin = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  cookie = restartLogin.headers.get('set-cookie')?.split(';')[0]
  assert.equal(restartLogin.status, 303)
  assert.ok(cookie)
  const restored = await invoke('status', { provider: 'openai' })
  if (upgradeTo) {
    await verifyModels(url, invoke, true)
    const gateway = await invoke('status', { provider })
    assert.equal(gateway.enabled, true)
    assert.ok(gateway.models.some((model) => model.id === 'gpt-5.4'))
    assert.deepEqual(
      gateway.capabilities['gpt-5.4'].reasoning,
      status.capabilities['gpt-5.4'].reasoning,
    )
  }
  assert.equal(restored.contextWindows['gpt-5.4'].mode, '516k')
  assert.equal(restored.contextWindows['gpt-5.4'].effectiveTokens, 516000)
  const rows = parse(await readFile(patch, 'utf8'))
  const adapter =
    rows.find(({ id }) => id === adapterId) ??
    rows
      .flatMap(({ insert }) => insert ?? [])
      .find(({ id }) => id === adapterId)
  assert.deepEqual(
    adapter.config.providers['openai-codex'].modelOverrides,
    legacyOverride,
  )
  successMessage = `DSH ${version}${upgradeTo ? ` -> ${upgradeTo}` : ''} (${adapterId}): verified actual provider addressing, SRC refresh/configure, browser sync/enable, presets across host restart, ${browserResult}`
} catch (error) {
  const keys = [openaiKey, env.DSH_GPT_GATEWAY_TEST_KEY, catalogKey]
  if (output) console.error(redactHostLog(output, keys))
  primaryFailure = new Error(redactHostLog(error.message, keys))
}
await finishFixture(
  primaryFailure,
  async () => {
    if (
      host &&
      host.exitCode === null &&
      host.signalCode === null &&
      !host.killed
    )
      await stopHost(host, exited)
  },
  async () => {
    upstream.closeAllConnections()
    if (upstream.listening)
      await new Promise((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      )
  },
  async () => {
    if (!host || host.exitCode !== null || host.signalCode !== null)
      await rm(fixture, { recursive: true, force: true })
    else console.error(`Host exit unconfirmed; retained ${fixture}`)
  },
)
console.log(successMessage)
