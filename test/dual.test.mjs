// Pure-function and on-disk build tests for dsh-lecture-dual.
//
// These pin the promises the page makes: one row per slide window, a jump link
// per note paragraph, an empty box — never an invented image — for anything
// that was not captured, and a source header that does not change its story
// based on how the build went.

import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildPage,
  buildRows,
  formatClock,
  gradeSources,
  listPages,
  normalizeFrames,
  paragraphize,
  parseCaptions,
  parseTime,
  renderPage,
  replayHref,
  resolveInside,
} from '../src/dual.js'

function vtt(blocks) {
  return 'WEBVTT\n\n' + blocks.map((block) => block).join('\n\n') + '\n'
}

function makeWorkspace() {
  return mkdtempSync(join(tmpdir(), 'lecture-dual-'))
}

function writeBundle(root, options) {
  const settings = options || {}
  const dir = join(root, settings.name || 'bundle')
  mkdirSync(join(dir, 'slides'), { recursive: true })
  writeFileSync(join(dir, 'lecture.json'), JSON.stringify(settings.manifest || {
    title: '测试讲座',
    replayUrl: 'https://example.invalid/replay?course=test',
    captions: 'captions.vtt',
    frames: 'frames.json',
  }, null, 2), 'utf8')
  writeFileSync(join(dir, 'captions.vtt'), settings.captions || vtt([
    '00:00:00.000 --> 00:00:20.000\n第一段字幕。',
    '00:00:22.000 --> 00:00:40.000\n第二段字幕。',
  ]), 'utf8')
  if (settings.frames !== undefined) {
    writeFileSync(join(dir, 'frames.json'), JSON.stringify(settings.frames, null, 2), 'utf8')
  }
  if (settings.image !== false) {
    writeFileSync(join(dir, 'slides', 'slide.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#fff"/></svg>', 'utf8')
  }
  return dir
}

// ---- time -----------------------------------------------------------------

test('parseTime accepts seconds, mm:ss, h:mm:ss and caption fractions', () => {
  assert.equal(parseTime(75), 75)
  assert.equal(parseTime('12:30'), 750)
  assert.equal(parseTime('1:02:03'), 3723)
  assert.equal(parseTime('00:00:38.900'), 38)
  assert.equal(parseTime('00:00:01,500'), 1)
  assert.equal(parseTime(' 75 '), 75)
})

test('parseTime rejects text, negatives and malformed stamps', () => {
  assert.equal(parseTime('abc'), null)
  assert.equal(parseTime('-1'), null)
  assert.equal(parseTime(Number.NaN), null)
  assert.equal(parseTime('12:99'), null)
  assert.equal(parseTime(''), null)
})

test('formatClock keeps mm:ss and lets minutes pass 59', () => {
  assert.equal(formatClock(0), '00:00')
  assert.equal(formatClock(750), '12:30')
  assert.equal(formatClock(3900), '65:00')
  assert.equal(formatClock(Number.NaN), '00:00')
})

test('replayHref appends t= without losing the replay query', () => {
  const href = replayHref('https://classroom.zju.edu.cn/livingroom?course_id=1&sub_id=2', 750)
  assert.match(href, /course_id=1/)
  assert.match(href, /sub_id=2/)
  assert.match(href, /t=750/)
})

test('replayHref handles hash-routed replay URLs', () => {
  const href = replayHref('https://interactivemeta.example/#/replay?course_id=1&sub_id=2', 90)
  assert.match(href, /#\/replay\?/)
  assert.match(href, /t=90/)
})

test('replayHref returns no link for an invalid base', () => {
  assert.equal(replayHref('', 10), '')
  assert.equal(replayHref('not a url', 10), '')
})

// ---- captions -------------------------------------------------------------

test('parseCaptions reads WEBVTT cues, settings and speaker tags', () => {
  const text = [
    'WEBVTT',
    '',
    'NOTE this note is ignored',
    '',
    '00:00:01.000 --> 00:00:04.000 align:start position:10%',
    '<v Teacher>第一句</v>',
    '',
    '00:00:06.000 --> 00:00:10.000',
    '第二句 &amp; 第三句',
  ].join('\n')
  const parsed = parseCaptions(text)
  assert.equal(parsed.format, 'vtt')
  assert.equal(parsed.cues.length, 2)
  assert.equal(parsed.cues[0].start, 1)
  assert.equal(parsed.cues[0].text, '第一句')
  assert.equal(parsed.cues[1].text, '第二句 & 第三句')
})

test('parseCaptions reads SRT with index lines and comma fractions', () => {
  const text = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    'First line',
    '',
    '2',
    '00:00:05,000 --> 00:00:08,000',
    'Second line',
  ].join('\n')
  const parsed = parseCaptions(text)
  assert.equal(parsed.format, 'srt')
  assert.equal(parsed.cues.length, 2)
  assert.equal(parsed.cues[1].start, 5)
})

test('parseCaptions joins Chinese cue lines without spaces and sorts by time', () => {
  const text = vtt([
    '00:00:03.000 --> 00:00:05.000\n第三句',
    '00:00:00.000 --> 00:00:02.000\n第一句\n接着',
  ])
  const parsed = parseCaptions(text)
  assert.equal(parsed.cues.length, 2)
  assert.equal(parsed.cues[0].text, '第一句接着')
  assert.equal(parsed.cues[0].start, 0)
})

test('parseCaptions returns no cues for empty or header-only input', () => {
  assert.deepEqual(parseCaptions('').cues, [])
  assert.deepEqual(parseCaptions('WEBVTT\n').cues, [])
})

test('paragraphize splits on silence and on maximum span', () => {
  const cues = [
    { start: 0, end: 10, text: 'a' },
    { start: 12, end: 20, text: 'b' },
    { start: 40, end: 50, text: 'c' },
  ]
  const gap = paragraphize(cues, { mergeGap: 6 })
  assert.equal(gap.length, 2)
  assert.equal(gap[0].text, 'a b')
  const capped = paragraphize([
    { start: 0, end: 10, text: 'a' },
    { start: 12, end: 30, text: 'b' },
    { start: 32, end: 60, text: 'c' },
  ], { mergeGap: 6, maxParagraph: 40 })
  assert.ok(capped.length >= 2)
})

// ---- frames and rows ------------------------------------------------------

test('normalizeFrames sorts by time and keeps the first duplicate', () => {
  const frames = normalizeFrames({ frames: [
    { at: '10:00', image: 'a.png' },
    { at: '00:00', image: 'b.png' },
    { at: '00:00', image: 'c.png' },
    { at: 'bad', image: 'd.png' },
  ] })
  assert.equal(frames.length, 2)
  assert.equal(frames[0].at, 0)
  assert.equal(frames[0].image, 'b.png')
  assert.equal(frames[1].at, 600)
})

test('buildRows makes one row per slide window and attaches notes by midpoint', () => {
  const cues = [
    { start: 5, end: 25, text: '开场' },
    { start: 310, end: 330, text: '中间' },
  ]
  const frames = [
    { at: 0, status: 'captured', src: 'frames/frame-01.svg', declared: true },
    { at: 600, status: 'missing', declared: true },
  ]
  const rows = buildRows(cues, frames, { replayUrl: 'https://example.invalid/replay' })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].start, 0)
  assert.equal(rows[1].start, 600)
  assert.equal(rows[0].notes.length, 2)
  assert.equal(rows[0].notes[0].clock, '00:05')
  assert.equal(rows[0].notes[1].clock, '05:10')
  assert.match(rows[0].notes[0].href, /t=5/)
  assert.equal(rows[1].notes.length, 0)
  assert.equal(rows[0].frame.status, 'captured')
})

test('buildRows with no frames keeps an empty box per caption paragraph', () => {
  const cues = [
    { start: 0, end: 10, text: 'a' },
    { start: 40, end: 50, text: 'b' },
  ]
  const rows = buildRows(cues, [], {})
  assert.equal(rows.length, 2)
  assert.equal(rows[0].frame.status, 'missing')
  assert.equal(rows[0].frame.declared, false)
  assert.equal(rows[0].notes.length, 1)
})

test('buildRows applies a notes.json override to the matching paragraph', () => {
  const cues = [{ start: 300, end: 340, text: '字幕原文' }]
  const rows = buildRows(cues, [{ at: 300, status: 'missing', declared: true }], {
    notes: [{ at: 300, text: '整理后的段落', basis: 'transcript-edit' }],
  })
  assert.equal(rows[0].notes.length, 1)
  assert.equal(rows[0].notes[0].text, '整理后的段落')
  assert.equal(rows[0].notes[0].basis, 'transcript-edit')
})

// ---- grading and rendering ------------------------------------------------

test('gradeSources reports missing material without upgrading its channel', () => {
  const rows = [{ frame: { status: 'missing', declared: true } }]
  const sources = gradeSources([], rows)
  assert.equal(sources[0].status, 'missing')
  assert.equal(sources[0].channel, '公开抓取')
  assert.equal(sources[1].status, 'missing')
  assert.equal(sources[1].channel, '需 ZJU 登录')
  assert.equal(sources[2].status, 'unverified')
})

test('gradeSources reports partial capture when some frames are real', () => {
  const rows = [
    { frame: { status: 'captured', declared: true } },
    { frame: { status: 'missing', declared: true } },
  ]
  const sources = gradeSources([{ start: 0, end: 1, text: 'x' }], rows)
  assert.equal(sources[0].status, 'captured')
  assert.equal(sources[1].status, 'partial')
  assert.match(sources[1].detail, /1\/2/)
})

test('renderPage always prints the fixed source grading and the empty-box rule', () => {
  const html = renderPage({
    title: '测试',
    rows: [],
    sources: gradeSources([], []),
    notices: ['空框表示该时段幻灯片未抓到，不是加载失败；本页从不生成、重画或补拍替代幻灯片。'],
  })
  assert.match(html, /字幕/)
  assert.match(html, /公开抓取/)
  assert.match(html, /幻灯片/)
  assert.match(html, /需 ZJU 登录/)
  assert.match(html, /未核实/)
  assert.match(html, /空框表示该时段幻灯片未抓到/)
  assert.match(html, /没有可对齐的素材/)
})

test('renderPage renders a clickable mm:ss stamp and never an img for a missing frame', () => {
  const rows = [
    {
      index: 0,
      start: 750,
      end: 780,
      rangeLabel: '12:30 – 13:00',
      frame: { status: 'missing', declared: true, at: 750, reason: '需 ZJU 登录，未抓取' },
      notes: [{ clock: '12:30', start: 750, text: '这一段是字幕', basis: 'transcript', href: 'https://example.invalid/replay?t=750' }],
    },
    {
      index: 1,
      start: 780,
      end: 800,
      rangeLabel: '13:00 – 13:20',
      frame: { status: 'captured', declared: true, at: 780, src: 'frames/frame-02.png', label: '' },
      notes: [],
    },
  ]
  const html = renderPage({ title: '测试', rows: rows, sources: gradeSources([], rows) })
  assert.match(html, /<a class="ld-stamp" href="https:\/\/example\.invalid\/replay\?t=750"/)
  assert.match(html, />12:30</)
  assert.match(html, /未抓取/)
  assert.match(html, /不补替代图/)
  assert.equal((html.match(/<img /g) || []).length, 1, 'exactly one captured frame is rendered as an image')
  assert.match(html, /frames\/frame-02\.png/)
  assert.match(html, /12:30 – 13:00/)
})

test('renderPage escapes titles, notes and attributes', () => {
  const rows = [{
    index: 0,
    start: 0,
    end: 10,
    rangeLabel: '00:00 – 00:10',
    frame: { status: 'missing', declared: true, at: 0, reason: '<script>alert(1)</script>' },
    notes: [{ clock: '00:00', text: '<img src=x onerror=alert(1)>', basis: 'transcript', href: '' }],
  }]
  const html = renderPage({ title: '<script>alert(1)</script>', rows: rows, sources: gradeSources([], rows) })
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'))
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test('renderPage marks a sample bundle and repeats its notice', () => {
  const html = renderPage({
    title: '合成样例',
    sample: true,
    notices: ['不对应任何真实课堂'],
    rows: [],
    sources: gradeSources([], []),
  })
  assert.match(html, /合成样例 · 非真实课堂/)
  assert.match(html, /不对应任何真实课堂/)
})

// ---- paths ----------------------------------------------------------------

test('resolveInside accepts nested paths and rejects traversal or absolute paths', () => {
  const root = makeWorkspace()
  const absolute = join(tmpdir(), 'lecture-dual-elsewhere')
  assert.match(resolveInside(root, 'a/b'), /a/)
  assert.throws(() => resolveInside(root, '..'), (error) => error.code === 'OUTSIDE_WORKSPACE')
  assert.throws(() => resolveInside(root, '../sibling'), (error) => error.code === 'OUTSIDE_WORKSPACE')
  assert.throws(() => resolveInside(root, absolute), (error) => error.code === 'OUTSIDE_WORKSPACE')
})

// ---- buildPage ------------------------------------------------------------

test('buildPage writes a page, copies real frames and reports stats', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    frames: {
      frames: [
        { at: '00:00', image: 'slides/slide.svg', label: '标题页' },
        { at: '05:00', image: null },
      ],
    },
  })
  const report = buildPage({ workspace: root, bundleDir: bundle })
  assert.equal(report.stats.framesDeclared, 2)
  assert.equal(report.stats.framesCaptured, 1)
  assert.equal(report.stats.framesMissing, 1)
  assert.equal(report.stats.rows, 2)
  assert.ok(existsSync(report.htmlPath))
  assert.ok(existsSync(join(report.dir, 'frames', 'frame-01.svg')))
  assert.ok(existsSync(join(report.dir, 'page.json')))
  const html = readFileSync(report.htmlPath, 'utf8')
  assert.match(html, /公开抓取/)
  assert.match(html, /需 ZJU 登录/)
  assert.match(html, /frames\/frame-01\.svg/)
  assert.match(html, /t=0/)
  const stored = JSON.parse(readFileSync(join(report.dir, 'page.json'), 'utf8'))
  assert.equal(stored.rows, 2)
  assert.equal(stored.framesMissing, 1)
})

test('buildPage is deterministic for the same bundle and title', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    frames: { frames: [{ at: 0, image: 'slides/slide.svg' }] },
  })
  const first = buildPage({ workspace: root, bundleDir: bundle })
  const second = buildPage({ workspace: root, bundleDir: bundle })
  assert.equal(first.id, second.id)
})

test('buildPage never renders a declared-but-missing image as an img', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    image: false,
    frames: { frames: [{ at: 0, image: 'slides/missing.svg' }] },
  })
  const report = buildPage({ workspace: root, bundleDir: bundle })
  assert.equal(report.stats.framesMissing, 1)
  const html = readFileSync(report.htmlPath, 'utf8')
  assert.equal((html.match(/<img /g) || []).length, 0)
  assert.match(html, /未抓取/)
})

test('buildPage rejects a non-image extension instead of serving it', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    frames: { frames: [{ at: 0, image: 'slides/note.txt' }] },
  })
  writeFileSync(join(bundle, 'slides', 'note.txt'), 'not an image', 'utf8')
  const report = buildPage({ workspace: root, bundleDir: bundle })
  assert.equal(report.stats.framesMissing, 1)
  assert.equal((readFileSync(report.htmlPath, 'utf8').match(/<img /g) || []).length, 0)
})

test('buildPage refuses a bundle outside the workspace', () => {
  const root = makeWorkspace()
  const outside = mkdtempSync(join(tmpdir(), 'lecture-dual-outside-'))
  writeFileSync(join(outside, 'lecture.json'), '{"title":"outside"}', 'utf8')
  assert.throws(
    () => buildPage({ workspace: root, bundleDir: outside }),
    (error) => error.code === 'OUTSIDE_WORKSPACE',
  )
})

test('buildPage requires lecture.json and reports a typed error', () => {
  const root = makeWorkspace()
  const bundle = join(root, 'empty-bundle')
  mkdirSync(bundle, { recursive: true })
  assert.throws(
    () => buildPage({ workspace: root, bundleDir: bundle }),
    (error) => error.code === 'NO_MANIFEST',
  )
})

test('buildPage with no frames gives every caption paragraph an empty box', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, { frames: undefined, image: false })
  const report = buildPage({ workspace: root, bundleDir: bundle })
  const html = readFileSync(report.htmlPath, 'utf8')
  assert.equal(report.stats.framesDeclared, 0)
  assert.equal(report.stats.framesMissing, 0)
  assert.ok(report.stats.rows >= 1)
  assert.equal((html.match(/<img /g) || []).length, 0)
  assert.match(html, /未声明幻灯片帧/)
})

test('buildPage honours a notes.json override', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    frames: { frames: [{ at: 0, image: 'slides/slide.svg' }] },
  })
  writeFileSync(join(bundle, 'notes.json'), JSON.stringify({
    notes: [{ at: '00:00', basis: 'transcript-edit', text: '整理后的一句话' }],
  }), 'utf8')
  const report = buildPage({ workspace: root, bundleDir: bundle })
  const html = readFileSync(report.htmlPath, 'utf8')
  assert.match(html, /整理后的一句话/)
  assert.match(html, /字幕整理/)
})

test('buildPage reports a missing caption file in the page notices', () => {
  const root = makeWorkspace()
  const bundle = writeBundle(root, {
    manifest: { title: '缺字幕', captions: 'nope.vtt' },
    frames: { frames: [{ at: 0, image: 'slides/slide.svg' }] },
  })
  const report = buildPage({ workspace: root, bundleDir: bundle })
  assert.ok(report.warnings.some((line) => /字幕文件不存在/.test(line)))
  const html = readFileSync(report.htmlPath, 'utf8')
  assert.match(html, /字幕文件不存在/)
  assert.match(html, /未抓取/)
})

test('listPages reads page.json files newest first', () => {
  const root = makeWorkspace()
  const pagesRoot = join(root, '.dsh-lecture-dual', 'pages')
  mkdirSync(join(pagesRoot, 'a'), { recursive: true })
  mkdirSync(join(pagesRoot, 'b'), { recursive: true })
  writeFileSync(join(pagesRoot, 'a', 'page.json'), JSON.stringify({ id: 'a', title: 'A', builtAt: '2026-01-01T00:00:00.000Z' }), 'utf8')
  writeFileSync(join(pagesRoot, 'b', 'page.json'), JSON.stringify({ id: 'b', title: 'B', builtAt: '2026-02-01T00:00:00.000Z' }), 'utf8')
  const pages = listPages(root, 2)
  assert.equal(pages.length, 2)
  assert.equal(pages[0].id, 'b')
})
