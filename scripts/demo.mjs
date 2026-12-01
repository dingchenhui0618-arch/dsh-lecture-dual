#!/usr/bin/env node
// Build the bundled synthetic example into docs/demo/ for a local preview or
// screenshot. This is not part of the plugin runtime; it exists so README's
// hero image is produced by the same renderer users get, not by a mock.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPage } from '../src/dual.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundleDir = join(root, 'examples', 'demo-bundle')

const report = buildPage({ workspace: root, bundleDir: bundleDir, outputDir: 'docs/demo' })
console.log(JSON.stringify({
  htmlPath: report.htmlPath,
  id: report.id,
  stats: report.stats,
  warnings: report.warnings,
}, null, 2))
