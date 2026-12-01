// Host-half tests. They drive the real apply() against a stub ctx, so route
// registration, build, file serving, workspace traversal rejection and unload
// teardown are pinned without a running harness.

import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../src/host.js'

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value)
    },
    end(data) {
      this.body = data
    },
  }
}

function makeReq(method, url, body) {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  return req
}

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'lecture-dual-host-'))
  const bundle = join(root, 'bundle')
  mkdirSync(join(bundle, 'slides'), { recursive: true })
  writeFileSync(join(bundle, 'lecture.json'), JSON.stringify({
    title: '路由测试',
    replayUrl: 'https://example.invalid/replay?course=route',
    captions: 'captions.vtt',
    frames: 'frames.json',
  }), 'utf8')
  writeFileSync(join(bundle, 'captions.vtt'), [
    'WEBVTT',
    '',
    '00:00:00.000 --> 00:00:20.000',
    '第一段。',
    '',
    '00:00:22.000 --> 00:00:40.000',
    '第二段。',
  ].join('\n'), 'utf8')
  writeFileSync(join(bundle, 'frames.json'), JSON.stringify({
    frames: [
      { at: '00:00', image: 'slides/slide.svg' },
      { at: '05:00', image: null },
    ],
  }), 'utf8')
  writeFileSync(join(bundle, 'slides', 'slide.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#fff"/></svg>', 'utf8')
  return root
}

function setup(options) {
  const settings = options || {}
  const routes = []
  const disposers = []

  const webServer = {
    register(route) {
      if (settings.registerThrows === true) throw new Error('webServer.register is unavailable')
      routes.push(route)
      if (settings.registerReturnsUndefined === true) return undefined
      return function () {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }

  const ctx = {
    webServer: webServer,
    get() { return undefined },
    on() { return function () {} },
    effect(fn) {
      const dispose = fn()
      const wrapped = typeof dispose === 'function' ? dispose : function () {}
      disposers.push(wrapped)
      return wrapped
    },
  }

  apply(ctx, { workspace: settings.workspace || makeWorkspace() })

  return {
    routes: routes,
    dispose() {
      const pending = disposers.splice(0)
      for (const dispose of pending) dispose()
    },
    async call(method, url, body) {
      const route = routes[0]
      assert.ok(route, 'the route was registered')
      const req = makeReq(method, url, body)
      const res = makeRes()
      await route.handler(req, res)
      const isJson = String(res.headers['content-type'] || '').includes('application/json')
      let json
      if (isJson && typeof res.body === 'string') json = JSON.parse(res.body)
      return { status: res.statusCode, headers: res.headers, body: res.body, json: json }
    },
  }
}

test('apply registers a prefix route at /dsh-lecture-dual', () => {
  const h = setup({})
  assert.equal(h.routes.length, 1)
  assert.equal(h.routes[0].kind, 'prefix')
  assert.equal(h.routes[0].path, '/dsh-lecture-dual')
})

test('state reports the workspace, page list and fixed grading channels', async () => {
  const workspace = makeWorkspace()
  const h = setup({ workspace: workspace })
  const out = await h.call('GET', '/dsh-lecture-dual/state')
  assert.equal(out.status, 200)
  assert.equal(out.json.ok, true)
  assert.equal(out.json.workspace, workspace)
  assert.deepEqual(out.json.pages, [])
  const channels = out.json.grading.map((grade) => grade.channel)
  assert.ok(channels.includes('公开抓取'))
  assert.ok(channels.includes('需 ZJU 登录'))
  assert.ok(channels.some((channel) => channel.includes('t=')))
})

test('the build route writes a page and both the page and its frame are served', async () => {
  const workspace = makeWorkspace()
  const h = setup({ workspace: workspace })
  const built = await h.call('POST', '/dsh-lecture-dual/build', { bundle: 'bundle' })
  assert.equal(built.status, 200)
  assert.equal(built.json.ok, true)
  assert.equal(built.json.stats.framesCaptured, 1)
  assert.equal(built.json.stats.framesMissing, 1)

  const pageUrl = built.json.page.href
  assert.match(pageUrl, /^\/dsh-lecture-dual\/pages\//)
  const page = await h.call('GET', pageUrl)
  assert.equal(page.status, 200)
  assert.match(String(page.body), /公开抓取/)
  assert.match(String(page.body), /需 ZJU 登录/)

  const asset = await h.call('GET', pageUrl + 'frames/frame-01.svg')
  assert.equal(asset.status, 200)
  assert.equal(asset.headers['content-type'], 'image/svg+xml')
  assert.match(String(asset.body), /<svg/)

  const state = await h.call('GET', '/dsh-lecture-dual/state')
  assert.equal(state.json.pages.length, 1)
  assert.equal(state.json.pages[0].id, built.json.id)
})

test('a bundle path outside the workspace is refused before reading', async () => {
  const workspace = makeWorkspace()
  const h = setup({ workspace: workspace })
  const outside = mkdtempSync(join(tmpdir(), 'lecture-dual-outside-'))
  const out = await h.call('POST', '/dsh-lecture-dual/build', { bundle: outside })
  assert.equal(out.status, 400)
  assert.equal(out.json.code, 'OUTSIDE_WORKSPACE')
  assert.equal(out.json.ok, false)
})

test('a missing or empty bundle is a typed 400, not a crash', async () => {
  const h = setup({})
  const empty = await h.call('POST', '/dsh-lecture-dual/build', {})
  assert.equal(empty.status, 400)
  assert.equal(empty.json.code, 'NO_BUNDLE')
  const badJson = await h.call('POST', '/dsh-lecture-dual/build', '{not json')
  assert.equal(badJson.status, 400)
  assert.equal(badJson.json.code, 'NO_BUNDLE')
})

test('unknown page ids and traversal attempts never read outside the page root', async () => {
  const h = setup({})
  const missing = await h.call('GET', '/dsh-lecture-dual/pages/does-not-exist/')
  assert.equal(missing.status, 404)

  const traversal = await h.call('GET', '/dsh-lecture-dual/pages/..%2F..%2Fsomething/')
  assert.equal(traversal.status, 400)
  assert.equal(traversal.json.code, 'BAD_PAGE_PATH')

  const fileTraversal = await h.call('GET', '/dsh-lecture-dual/pages/abc/..%2Fpage.json')
  assert.equal(fileTraversal.status, 400)
  assert.equal(fileTraversal.json.code, 'BAD_PAGE_PATH')
})

test('wrong methods and unknown routes answer without touching the filesystem', async () => {
  const h = setup({})
  const wrong = await h.call('POST', '/dsh-lecture-dual/state')
  assert.equal(wrong.status, 405)
  const unknown = await h.call('GET', '/dsh-lecture-dual/nope')
  assert.equal(unknown.status, 404)
})

test('unloading removes the route', () => {
  const h = setup({})
  assert.equal(h.routes.length, 1)
  h.dispose()
  assert.equal(h.routes.length, 0)
})

test('a webServer that refuses to register does not abort apply()', () => {
  const h = setup({ registerThrows: true })
  assert.equal(h.routes.length, 0)
  h.dispose()
})

test('a register() that returns no disposer is tolerated on unload', () => {
  const h = setup({ registerReturnsUndefined: true })
  assert.equal(h.routes.length, 1)
  // Nothing can remove a route whose registration returned no disposer; the
  // contract is only that unloading must not throw or double-dispose.
  assert.doesNotThrow(() => h.dispose())
})
