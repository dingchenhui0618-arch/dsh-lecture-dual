// Host half of dsh-lecture-dual.
//
// Owns the workspace boundary and serves the generated pages. The browser half
// never touches the filesystem: it asks this route to build a bundle and then
// links to the page this route serves.
//
// Routes (prefix /dsh-lecture-dual):
//   GET  /dsh-lecture-dual/state
//   POST /dsh-lecture-dual/build          { bundle: "<path under workspace>" }
//   GET  /dsh-lecture-dual/pages/<id>/    generated index.html
//   GET  /dsh-lecture-dual/pages/<id>/... frames and page.json under that page
//
// The route is the disposable half, like every DSH panel: if webServer refuses
// the registration, apply() still exposes the builder but keeps the harness up.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { PAGE_ROOT, VERSION, buildPage, listPages, resolveInside } from './dual.js'

export const name = 'dsh-lecture-dual'
export const inject = ['webServer']

const ROUTE_ROOT = '/dsh-lecture-dual'

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function sendFile(res, path) {
  const data = readFileSync(path)
  res.statusCode = 200
  res.setHeader('content-type', CONTENT_TYPES[extname(path).toLowerCase()] || 'application/octet-stream')
  res.setHeader('content-length', String(data.length))
  res.setHeader('cache-control', path.endsWith('.html') ? 'no-store' : 'private, max-age=300')
  res.end(data)
}

function readBody(req) {
  return new Promise(function (resolveBody) {
    let raw = ''
    req.on('data', function (chunk) {
      raw += chunk
      if (raw.length > 1048576) req.destroy()
    })
    req.on('end', function () {
      try {
        resolveBody(raw.length > 0 ? JSON.parse(raw) : {})
      } catch (error) {
        resolveBody({})
      }
    })
    req.on('error', function () {
      resolveBody({})
    })
  })
}

// Split "/dsh-lecture-dual/pages/abc/" into ["pages", "abc"]. Decoding happens
// here so a percent-encoded ".." is still checked by resolveInside afterwards.
function routeParts(url) {
  const path = String(url || '').split('?')[0].replace(/\/+$/, '')
  const rest = path.replace(/^\/dsh-lecture-dual\/?/, '')
  if (rest.length === 0) return []
  return rest.split('/').map(function (part) {
    try {
      return decodeURIComponent(part)
    } catch (error) {
      return part
    }
  }).filter(function (part) { return part.length > 0 })
}

function summarizeError(error) {
  return String((error && error.message) || error)
}

export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}
  const workspace = resolve(typeof settings.workspace === 'string' && settings.workspace.length > 0
    ? settings.workspace
    : (typeof process.env.DSH_WORKSPACE === 'string' && process.env.DSH_WORKSPACE.length > 0 ? process.env.DSH_WORKSPACE : process.cwd()))
  const defaultBundle = typeof settings.defaultBundle === 'string' ? settings.defaultBundle : 'examples/demo-bundle'
  const pageLimit = Number.isInteger(settings.pageLimit) ? settings.pageLimit : 40

  function statePayload() {
    return {
      ok: true,
      version: VERSION,
      workspace: workspace,
      pageRoot: PAGE_ROOT,
      defaultBundle: defaultBundle,
      pages: listPages(workspace, pageLimit),
      grading: [
        { id: 'transcript', label: '字幕', channel: '公开抓取' },
        { id: 'slides', label: '幻灯片', channel: '需 ZJU 登录' },
        { id: 'jump', label: '回看链接', channel: 'URL 追加 t= 秒', note: '平台支持性未核实' },
      ],
    }
  }

  async function handle(req, res) {
    const parts = routeParts(req.url)
    const method = parts[0] === undefined ? 'state' : parts[0]

    if (method === 'state') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      sendJson(res, 200, statePayload())
      return
    }

    if (method === 'build') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const body = await readBody(req)
      const bundle = typeof body.bundle === 'string' ? body.bundle.trim() : ''
      if (bundle.length === 0) {
        sendJson(res, 400, { ok: false, code: 'NO_BUNDLE', error: 'bundle 不能为空；填讲义素材目录（工作区内相对路径）' })
        return
      }
      try {
        const bundleDir = resolveInside(workspace, bundle, '讲义素材目录')
        const report = buildPage({ workspace: workspace, bundleDir: bundleDir })
        sendJson(res, 200, {
          ok: true,
          id: report.id,
          page: report.page,
          stats: report.stats,
          sources: report.sources,
          warnings: report.warnings,
        })
      } catch (error) {
        const known = error && typeof error.code === 'string'
        sendJson(res, known ? 400 : 500, {
          ok: false,
          code: known ? error.code : 'BUILD_FAILED',
          error: summarizeError(error),
        })
      }
      return
    }

    if (method === 'pages') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const id = parts[1]
      if (id === undefined) {
        sendJson(res, 404, { error: 'page id missing' })
        return
      }
      let pageFile
      try {
        const pageDir = resolveInside(join(workspace, PAGE_ROOT, 'pages'), id, 'page id')
        const relativeFile = parts.slice(2).join('/') || 'index.html'
        pageFile = resolveInside(pageDir, relativeFile, 'page file')
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'BAD_PAGE_PATH', error: summarizeError(error) })
        return
      }
      if (!existsSync(pageFile) || !statSync(pageFile).isFile()) {
        sendJson(res, 404, { error: 'page not found' })
        return
      }
      try {
        sendFile(res, pageFile)
      } catch (error) {
        sendJson(res, 500, { error: summarizeError(error) })
      }
      return
    }

    sendJson(res, 404, { error: 'unknown method' })
  }

  // The page is the disposable half. If the host's webServer contract changes,
  // this plugin must not take the harness down with it. The builder above stays
  // importable and tested either way.
  ctx.effect(function () {
    let disposeRoute
    try {
      disposeRoute = ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_ROOT,
        handler: async function (req, res) {
          try {
            await handle(req, res)
          } catch (error) {
            try {
              sendJson(res, 500, { error: summarizeError(error) })
            } catch (inner) {
              // response already ended
            }
          }
        },
      })
    } catch (error) {
      disposeRoute = undefined
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[dsh-lecture-dual] could not register the page route; the builder still works', error)
      }
    }
    return function () {
      if (typeof disposeRoute === 'function') disposeRoute()
    }
  })
}
