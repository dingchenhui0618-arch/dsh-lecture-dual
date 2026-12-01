// Core of dsh-lecture-dual.
//
// One job: turn a lecture bundle whose material was fetched elsewhere into a
// two-column page. The left column holds the captured slide frame (or an empty
// frame box when nothing was captured); the right column holds the notes for
// that time window, each with a clickable mm:ss jump link.
//
// The rules that matter more than the layout:
//   * A frame is rendered only when an image file really exists and its
//     extension is a still image. There is no placeholder artwork, no "recreate
//     the slide" path, and no image reference is ever invented.
//   * Every page says where each column came from: transcript is a public
//     fetch, slides require a ZJU login, and the t= jump parameter is not
//     verified against the platform.
//   * Nothing here talks to the network, reads cookies, or knows what ZJU is.
//     It is a renderer, not a scraper.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'

export const VERSION = '0.1.0'
export const PAGE_ROOT = '.dsh-lecture-dual'

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif'])
const CUE_TIMESTAMP = /^((?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)(?:\s+(?:.*))?$/

const DEFAULT_OPTIONS = {
  mergeGap: 6,
  maxParagraph: 120,
  emptyWindow: 60,
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '')
}

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

// ---- time -----------------------------------------------------------------

// Accepts seconds, "mm:ss", "h:mm:ss" and VTT/SRT fractions. Returns whole
// seconds, or null. Fractional seconds are floored on purpose: a lecture jump
// link to 12:30 should not land at 12:30.6.
export function parseTime(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim().replace(',', '.')
  if (text.length === 0) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.floor(Number(text))
  const match = text.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?:\.\d+)?$/)
  if (!match) return null
  const first = Number(match[1])
  const second = Number(match[2])
  if (match[3] === undefined) return first * 60 + second
  return first * 3600 + second * 60 + Number(match[3])
}

// mm:ss, with minutes allowed to exceed 59 so a 90 minute lecture reads as
// 90:00 instead of rolling over to 1:30:00. That is the format a lecture
// timestamp convention uses, and it stays sortable.
export function formatClock(seconds) {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return String(minutes).padStart(2, '0') + ':' + String(rest).padStart(2, '0')
}

// Append a t=<seconds> jump parameter. Query-style URLs get it in the query;
// hash-routed replay URLs (#/replay?...), which the original upstream project
// also accepts, get it inside their fragment query. An invalid base URL yields
// no link at all rather than a broken one.
export function replayHref(baseUrl, seconds) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return ''
  let url
  try {
    url = new URL(baseUrl.trim())
  } catch (error) {
    return ''
  }
  const value = String(Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0)
  if (url.hash && url.hash.includes('?')) {
    const queryStart = url.hash.indexOf('?')
    const params = new URLSearchParams(url.hash.slice(queryStart + 1))
    params.set('t', value)
    url.hash = url.hash.slice(0, queryStart) + '?' + params.toString()
    return url.toString()
  }
  url.searchParams.set('t', value)
  return url.toString()
}

// ---- captions -------------------------------------------------------------

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
}

function isCjk(char) {
  return /[\u3000-\u9fff\uf900-\ufaff]/.test(char)
}

function joinText(left, right) {
  if (!left) return right
  if (!right) return left
  const a = left[left.length - 1]
  const b = right[0]
  return isCjk(a) || isCjk(b) ? left + right : left + ' ' + right
}

function cleanCueText(raw) {
  const withoutTags = decodeEntities(String(raw || '').replace(/<[^>]*>/g, ' '))
  const lines = withoutTags
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
  let text = ''
  for (const line of lines) text = joinText(text, line)
  return text.replace(/ (?=[，。！？；：、])/g, '').trim()
}

// Parses WEBVTT and SRT. Cue settings (`align:start position:10%`) and speaker
// annotations (`<v Teacher>`) are ignored; the spoken text is what matters.
export function parseCaptions(text, formatHint) {
  const source = stripBom(text).replace(/\r\n?/g, '\n')
  const hint = typeof formatHint === 'string' ? formatHint.toLowerCase().replace(/^\./, '') : ''
  const format = hint === 'srt' ? 'srt' : hint === 'vtt' ? 'vtt' : (/-->/.test(source) && /,\d{3}(?=\s*-->)/.test(source) ? 'srt' : 'vtt')
  const body = source
    .replace(/^\s*WEBVTT(?:[^\n]*)\n/, '')
    .replace(/^\n+/, '')
  const blocks = body.split(/\n{2,}/)
  const cues = []
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim().length > 0)
    if (lines.length === 0) continue
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0].trim())) continue
    const stampIndex = lines.findIndex((line) => line.includes('-->'))
    if (stampIndex < 0) continue
    const match = lines[stampIndex].trim().match(CUE_TIMESTAMP)
    if (!match) continue
    const start = parseTime(match[1])
    const end = parseTime(match[2])
    if (start === null || end === null) continue
    const spoken = cleanCueText(lines.slice(stampIndex + 1).join('\n'))
    if (spoken.length === 0) continue
    cues.push({ start, end: Math.max(start + 1, end), text: spoken })
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end)
  const deduped = []
  for (const cue of cues) {
    const previous = deduped[deduped.length - 1]
    if (previous && previous.start === cue.start && previous.text === cue.text) continue
    deduped.push(cue)
  }
  return { format, cues: deduped }
}

// Merge nearby cues into readable paragraphs. A window is cut when the silence
// between cues is long enough to be a topic change, or when the paragraph would
// run past maxParagraph seconds.
export function paragraphize(cues, options) {
  const settings = Object.assign({}, DEFAULT_OPTIONS, options || {})
  const paragraphs = []
  let current = null
  for (const cue of cues) {
    if (current === null) {
      current = { start: cue.start, end: cue.end, text: cue.text, cueCount: 1 }
      continue
    }
    const gap = cue.start - current.end
    const span = cue.end - current.start
    if (gap > settings.mergeGap || span > settings.maxParagraph) {
      paragraphs.push(current)
      current = { start: cue.start, end: cue.end, text: cue.text, cueCount: 1 }
      continue
    }
    current.end = Math.max(current.end, cue.end)
    current.text = joinText(current.text, cue.text)
    current.cueCount += 1
  }
  if (current !== null) paragraphs.push(current)
  return paragraphs
}

// ---- frames and rows ------------------------------------------------------

// Accepts either an array or { frames: [...] }. Ordering is by time; duplicate
// timestamps keep the first declaration. `image` stays exactly as declared —
// whether that file exists is decided later, on disk, never here.
export function normalizeFrames(input) {
  const raw = Array.isArray(input) ? input : input && Array.isArray(input.frames) ? input.frames : []
  const frames = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const at = parseTime(entry.at)
    if (at === null) continue
    if (frames.some((frame) => frame.at === at)) continue
    frames.push({
      at: at,
      image: typeof entry.image === 'string' && entry.image.trim().length > 0 ? entry.image.trim() : null,
      label: typeof entry.label === 'string' ? entry.label : '',
      needsLogin: entry.needsLogin === undefined ? true : entry.needsLogin === true,
      note: typeof entry.note === 'string' ? entry.note : '',
      // Resolved frames come back through buildRows; keep the on-disk verdict.
      status: entry.status === 'captured' ? 'captured' : entry.status === 'missing' ? 'missing' : undefined,
      src: typeof entry.src === 'string' && entry.src.length > 0 ? entry.src : null,
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      declared: entry.declared === false ? false : undefined,
    })
  }
  frames.sort((a, b) => a.at - b.at)
  return frames
}

function noteFor(paragraph, options) {
  const href = replayHref(options.replayUrl, paragraph.start)
  return {
    start: paragraph.start,
    end: paragraph.end,
    clock: formatClock(paragraph.start),
    href: href,
    text: paragraph.text,
    basis: paragraph.basis || 'transcript',
    cueCount: paragraph.cueCount,
  }
}

function windowEnd(start, next, cues) {
  let end = next !== undefined ? next : start + 1
  for (const cue of cues) {
    if (cue.end > end) end = cue.end
  }
  return end
}

// Build one row per slide window. When no frames were declared at all, each
// caption paragraph gets its own row with an empty frame box, so the left
// column still shows honestly that nothing was captured.
export function buildRows(cues, frames, options) {
  const settings = Object.assign({}, DEFAULT_OPTIONS, options || {})
  const declared = normalizeFrames(frames)
  const overrides = Array.isArray(options && options.notes) ? options.notes : []
  const rows = []

  if (declared.length === 0) {
    const paragraphs = paragraphize(cues, settings)
    for (let index = 0; index < paragraphs.length; index += 1) {
      const paragraph = paragraphs[index]
      const override = overrides.find((entry) => {
        const at = parseTime(entry && entry.at)
        return at !== null && at >= paragraph.start && at < Math.max(paragraph.end, paragraph.start + 1)
      })
      const noteParagraph = override
        ? { start: paragraph.start, end: paragraph.end, text: String(override.text || ''), basis: override.basis, cueCount: 0 }
        : paragraph
      rows.push({
        index: index,
        start: paragraph.start,
        end: paragraph.end,
        rangeLabel: formatClock(paragraph.start) + ' – ' + formatClock(paragraph.end),
        frame: { status: 'missing', declared: false, src: null, at: paragraph.start, label: '未抓取', reason: '未声明幻灯片帧；页面保留空框，不补图' },
        notes: noteParagraph.text ? [noteFor(noteParagraph, settings)] : [],
      })
    }
    return rows
  }

  const windows = []
  for (let index = 0; index < declared.length; index += 1) {
    const frame = declared[index]
    const next = index + 1 < declared.length ? declared[index + 1].at : undefined
    windows.push({ frame: frame, start: frame.at, end: next === undefined ? frame.at + 1 : next, cues: [] })
  }

  // Assign each cue to the last slide whose timestamp is at or before the cue's
  // midpoint. Cues that start before the first frame stay in the first row, and
  // cues after the last frame stay in the last row; nothing is dropped.
  for (const cue of cues) {
    const midpoint = (cue.start + cue.end) / 2
    let index = 0
    for (let i = 1; i < windows.length; i += 1) {
      if (windows[i].start <= midpoint) index = i
      else break
    }
    windows[index].cues.push(cue)
  }

  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index]
    const next = index + 1 < windows.length ? windows[index + 1].start : undefined
    const end = windowEnd(window.start, next, window.cues)
    const paragraphs = paragraphize(window.cues, settings)
    const notes = []
    if (paragraphs.length > 0) {
      for (const paragraph of paragraphs) {
        const override = overrides.find((entry) => {
          const at = parseTime(entry && entry.at)
          return at !== null && at >= paragraph.start && at < Math.max(paragraph.end, paragraph.start + 1)
        })
        if (override) {
          notes.push(noteFor({ start: paragraph.start, end: paragraph.end, text: String(override.text || ''), basis: override.basis, cueCount: 0 }, settings))
        } else {
          notes.push(noteFor(paragraph, settings))
        }
      }
    }
    const frame = window.frame
    rows.push({
      index: index,
      start: window.start,
      end: end,
      rangeLabel: formatClock(window.start) + ' – ' + formatClock(end),
      frame: {
        status: frame.status === 'captured' ? 'captured' : 'missing',
        declared: true,
        src: frame.status === 'captured' ? frame.src || null : null,
        at: frame.at,
        label: frame.label || '',
        reason: frame.status === 'captured' ? '' : frame.reason || (frame.needsLogin ? '\u9700 ZJU \u767b\u5f55\uff0c\u672a\u6293\u53d6' : '\u672a\u6293\u53d6'),
      },
      notes: notes,
    })
  }
  return rows
}

// ---- source grading -------------------------------------------------------

// The page header never guesses. A source is `captured` only when material
// exists, `partial` when some of it exists, and `missing` otherwise. Slide
// channel text stays "需 ZJU 登录" even when frames are present, because that
// is where they come from — not a claim about this particular run.
export function gradeSources(cues, rows) {
  const frameRows = rows.filter((row) => row.frame && row.frame.declared !== false)
  const declared = frameRows.length
  const captured = frameRows.filter((row) => row.frame.status === 'captured').length
  const missing = declared - captured
  let slideStatus = 'missing'
  if (captured > 0) slideStatus = missing > 0 ? 'partial' : 'captured'
  return [
    {
      id: 'transcript',
      label: '字幕',
      channel: '公开抓取',
      status: cues.length > 0 ? 'captured' : 'missing',
      detail: cues.length > 0 ? cues.length + ' 条字幕' : '未抓取，右栏无逐段笔记',
    },
    {
      id: 'slides',
      label: '幻灯片',
      channel: '需 ZJU 登录',
      status: slideStatus,
      detail: declared === 0
        ? '未声明帧，按字幕段落留空框'
        : captured + '/' + declared + ' 帧已抓取' + (missing > 0 ? '，' + missing + ' 帧留空' : ''),
    },
    {
      id: 'jump',
      label: '回看链接',
      channel: 'URL 追加 t= 秒',
      status: 'unverified',
      detail: '平台是否识别该参数未核实',
    },
  ]
}

// ---- rendering ------------------------------------------------------------

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;')
}

const BASIS_LABEL = {
  transcript: '字幕原文',
  'transcript-edit': '字幕整理',
  manual: '人工笔记',
}

function basisLabel(basis) {
  return BASIS_LABEL[basis] || (basis ? String(basis) : '来源未标注')
}

function statusTone(status) {
  if (status === 'captured') return 'tone-ok'
  if (status === 'partial') return 'tone-warn'
  if (status === 'unverified') return 'tone-note'
  return 'tone-gap'
}

function statusWord(status) {
  if (status === 'captured') return '已抓取'
  if (status === 'partial') return '部分抓取'
  if (status === 'unverified') return '未核实'
  return '未抓取'
}

function sourceBar(sources) {
  return sources.map((source) => {
    return [
      '<div class="ld-source ' + statusTone(source.status) + '">',
      '<div class="ld-source-top"><span class="ld-source-label">' + escapeHtml(source.label) + '</span>',
      '<span class="ld-source-channel">' + escapeHtml(source.channel) + '</span></div>',
      '<div class="ld-source-status"><span class="ld-dot" aria-hidden="true"></span>' + statusWord(source.status) + '</div>',
      '<div class="ld-source-detail">' + escapeHtml(source.detail) + '</div>',
      '</div>',
    ].join('')
  }).join('')
}

function frameCell(frame) {
  const alt = '幻灯片 ' + formatClock(frame.at) + (frame.label ? '：' + frame.label : '')
  if (frame.status === 'captured' && frame.src) {
    return [
      '<figure class="ld-frame">',
      '<img class="ld-frame-img" src="' + escapeAttr(frame.src) + '" alt="' + escapeAttr(alt) + '" loading="lazy">',
      '<figcaption class="ld-frame-cap"><span>' + formatClock(frame.at) + '</span><span class="ld-frame-tag">已抓取</span></figcaption>',
      '</figure>',
    ].join('')
  }
  return [
    '<div class="ld-frame ld-frame-missing" role="img" aria-label="' + escapeAttr(alt + '，未抓取') + '">',
    '<div class="ld-missing-body">',
    '<span class="ld-missing-mark" aria-hidden="true">—</span>',
    '<span class="ld-missing-title">未抓取</span>',
    '<span class="ld-missing-reason">' + escapeHtml(frame.reason || '未抓取') + '</span>',
    '<span class="ld-missing-rule">空框即缺图，不补替代图</span>',
    '</div>',
    '<div class="ld-missing-cap"><span>' + formatClock(frame.at) + '</span><span class="ld-frame-tag ld-frame-tag-gap">留空</span></div>',
    '</div>',
  ].join('')
}

function noteCell(note) {
  const text = note.text ? escapeHtml(note.text) : '该时段没有可用字幕；这是未抓取，不是空白渲染错误。'
  const link = note.href
    ? '<a class="ld-stamp" href="' + escapeAttr(note.href) + '" title="' + escapeAttr('在回放页定位到 ' + note.clock + '（t= 参数是否被平台识别未核实）') + '"><svg class="ld-play" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.2v9.6l7-4.8z"/></svg><span>' + note.clock + '</span></a>'
    : '<span class="ld-stamp ld-stamp-off"><span>' + (note.clock || '--:--') + '</span></span>'
  return [
    '<article class="ld-note">',
    '<div class="ld-note-head">' + link + '<span class="ld-basis">' + escapeHtml(basisLabel(note.basis)) + '</span></div>',
    '<p class="ld-note-text">' + text + '</p>',
    '</article>',
  ].join('')
}

function rowCell(row) {
  const hasNotes = row.notes.length > 0
  const notes = hasNotes
    ? row.notes.map(noteCell).join('')
    : '<div class="ld-note-empty">该时段字幕未抓取。右栏留白，左栏仍按时间对齐。</div>'
  return [
    '<li class="ld-row">',
    '<div class="ld-col ld-col-frame">' + frameCell(row.frame) + '</div>',
    '<div class="ld-col ld-col-note">',
    '<div class="ld-row-head"><span class="ld-range">' + escapeHtml(row.rangeLabel) + '</span>',
    '<span class="ld-row-count">' + (hasNotes ? row.notes.length + ' 段笔记' : '无笔记') + '</span></div>',
    notes,
    '</div>',
    '</li>',
  ].join('')
}

function buildCss() {
  return [
    ':root{--ld-bg:#f6f6f3;--ld-surface:#fff;--ld-surface-2:#fafaf7;--ld-border:#deded6;--ld-border-strong:#c9c9c0;--ld-text:#1b1b18;--ld-muted:#66665e;--ld-faint:#8b8b80;--ld-accent:#1f5eff;--ld-accent-ink:#17429f;--ld-ok:#0f7a4f;--ld-ok-bg:#eaf5ef;--ld-warn:#8a5a00;--ld-warn-bg:#fbf2e1;--ld-gap:#8e3b2c;--ld-gap-bg:#f8ece7;--ld-note:#4b5563;--ld-note-bg:#f0f1f2;--ld-sans:"Inter","Source Han Sans SC","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;--ld-serif:"Source Han Serif SC","Noto Serif SC","Songti SC",Georgia,"Times New Roman",serif;--ld-mono:ui-monospace,"SFMono-Regular",Consolas,"Liberation Mono",monospace;--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--s7:48px}',
    '*{box-sizing:border-box}',
    'html{-webkit-text-size-adjust:100%}',
    'body{margin:0;background:var(--ld-bg);color:var(--ld-text);font-family:var(--ld-sans);font-size:15px;line-height:1.6;text-rendering:optimizeLegibility}',
    '.ld-page{max-width:1180px;margin:0 auto;padding:var(--s6) var(--s5) var(--s7)}',
    '.ld-head{background:var(--ld-surface);border:1px solid var(--ld-border);border-radius:10px;padding:var(--s5);margin-bottom:var(--s5)}',
    '.ld-kicker{font-family:var(--ld-mono);font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--ld-faint)}',
    '.ld-head-top{display:flex;align-items:flex-start;gap:var(--s4);margin-top:var(--s2)}',
    '.ld-title{font-family:var(--ld-serif);font-size:30px;line-height:1.28;font-weight:600;margin:0;letter-spacing:.01em}',
    '.ld-sample{flex:none;margin-left:auto;font-size:11px;line-height:1.4;padding:var(--s1) var(--s2);border:1px dashed var(--ld-warn);border-radius:4px;color:var(--ld-warn);background:var(--ld-warn-bg);white-space:nowrap}',
    '.ld-sub{margin:var(--s2) 0 0;color:var(--ld-muted);font-size:14px}',
    '.ld-meta{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s5);margin-top:var(--s3);font-size:12px;color:var(--ld-muted)}',
    '.ld-meta b{font-weight:500;color:var(--ld-text)}',
    '.ld-sourcebar{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s2);margin-top:var(--s4);padding-top:var(--s4);border-top:1px solid var(--ld-border)}',
    '.ld-source{background:var(--ld-surface-2);border:1px solid var(--ld-border);border-left-width:3px;border-radius:6px;padding:var(--s2) var(--s3)}',
    '.ld-source-top{display:flex;align-items:baseline;gap:var(--s2);flex-wrap:wrap}',
    '.ld-source-label{font-size:12px;font-weight:600;letter-spacing:.04em}',
    '.ld-source-channel{font-family:var(--ld-mono);font-size:10px;color:var(--ld-faint)}',
    '.ld-source-status{display:flex;align-items:center;gap:var(--s1);font-size:12px;font-weight:600;margin-top:var(--s1)}',
    '.ld-source-detail{font-size:11px;color:var(--ld-muted);margin-top:2px}',
    '.ld-dot{width:6px;height:6px;border-radius:999px;background:currentColor;flex:none}',
    '.tone-ok{border-left-color:var(--ld-ok);color:var(--ld-ok)}.tone-ok .ld-source-label,.tone-ok .ld-source-detail{color:var(--ld-text)}',
    '.tone-warn{border-left-color:var(--ld-warn);color:var(--ld-warn)}.tone-warn .ld-source-label,.tone-warn .ld-source-detail{color:var(--ld-text)}',
    '.tone-gap{border-left-color:var(--ld-gap);color:var(--ld-gap)}.tone-gap .ld-source-label,.tone-gap .ld-source-detail{color:var(--ld-text)}',
    '.tone-note{border-left-color:var(--ld-note);color:var(--ld-note)}.tone-note .ld-source-label,.tone-note .ld-source-detail{color:var(--ld-text)}',
    '.ld-notices{margin:0 0 var(--s5);padding:0;list-style:none;display:flex;flex-direction:column;gap:var(--s1)}',
    '.ld-notice{display:flex;gap:var(--s2);font-size:12px;color:var(--ld-muted);line-height:1.5}',
    '.ld-notice-mark{font-family:var(--ld-mono);color:var(--ld-faint);flex:none}',
    '.ld-rows{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--s3)}',
    '.ld-row{display:grid;grid-template-columns:300px minmax(0,1fr);gap:var(--s4);background:var(--ld-surface);border:1px solid var(--ld-border);border-radius:8px;padding:var(--s3)}',
    '.ld-col{min-width:0}',
    '.ld-frame{margin:0;position:relative;border:1px solid var(--ld-border);border-radius:6px;overflow:hidden;background:var(--ld-surface-2)}',
    '.ld-frame-img{display:block;width:100%;aspect-ratio:16/9;object-fit:contain;background:#fff}',
    '.ld-frame-cap,.ld-missing-cap{display:flex;justify-content:space-between;gap:var(--s2);font-family:var(--ld-mono);font-size:10px;color:var(--ld-muted);padding:var(--s1) var(--s2);border-top:1px solid var(--ld-border);background:var(--ld-surface-2)}',
    '.ld-frame-tag{color:var(--ld-ok)}',
    '.ld-frame-tag-gap{color:var(--ld-gap)}',
    '.ld-frame-missing{border-style:dashed;border-color:var(--ld-border-strong);background:#f7f7f4;min-height:186px;display:flex;flex-direction:column}',
    '.ld-missing-body{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:var(--s1);padding:var(--s4);text-align:center}',
    '.ld-missing-mark{font-family:var(--ld-mono);font-size:22px;line-height:1;color:var(--ld-faint)}',
    '.ld-missing-title{font-size:13px;font-weight:600;color:var(--ld-gap)}',
    '.ld-missing-reason{font-size:11px;color:var(--ld-muted);max-width:24em}',
    '.ld-missing-rule{font-size:10px;letter-spacing:.04em;color:var(--ld-faint);border-top:1px solid var(--ld-border);padding-top:var(--s2);margin-top:var(--s1)}',
    '.ld-col-note{display:flex;flex-direction:column;gap:var(--s3)}',
    '.ld-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:var(--s2);padding-bottom:var(--s2);border-bottom:1px solid var(--ld-border)}',
    '.ld-range{font-family:var(--ld-mono);font-size:12px;font-variant-numeric:tabular-nums;color:var(--ld-text)}',
    '.ld-row-count{font-size:11px;color:var(--ld-faint)}',
    '.ld-note{display:flex;flex-direction:column;gap:var(--s2)}',
    '.ld-note-head{display:flex;align-items:center;gap:var(--s2);flex-wrap:wrap}',
    '.ld-stamp{display:inline-flex;align-items:center;gap:var(--s1);padding:2px var(--s2);border:1px solid color-mix(in srgb,var(--ld-accent) 30%,transparent);border-radius:4px;background:color-mix(in srgb,var(--ld-accent) 7%,transparent);color:var(--ld-accent-ink);font-family:var(--ld-mono);font-size:11px;font-variant-numeric:tabular-nums;text-decoration:none}',
    '.ld-stamp:hover{background:color-mix(in srgb,var(--ld-accent) 13%,transparent)}',
    '.ld-stamp-off{color:var(--ld-faint);border-color:var(--ld-border)}',
    '.ld-play{width:11px;height:11px;fill:currentColor;flex:none}',
    '.ld-basis{font-size:10px;letter-spacing:.05em;color:var(--ld-faint)}',
    '.ld-note-text{font-family:var(--ld-serif);font-size:15px;line-height:1.85;margin:0;color:var(--ld-text)}',
    '.ld-note-empty{font-size:12px;color:var(--ld-muted);border:1px dashed var(--ld-border);border-radius:4px;padding:var(--s2) var(--s3);background:var(--ld-surface-2)}',
    '.ld-empty{background:var(--ld-surface);border:1px dashed var(--ld-border-strong);border-radius:8px;padding:var(--s6) var(--s5);text-align:center}',
    '.ld-empty h2{font-family:var(--ld-serif);font-size:20px;margin:0 0 var(--s2);font-weight:600}',
    '.ld-empty p{margin:var(--s1) 0;color:var(--ld-muted);font-size:13px}',
    '.ld-foot{margin-top:var(--s5);padding-top:var(--s3);border-top:1px solid var(--ld-border);display:flex;flex-wrap:wrap;justify-content:space-between;gap:var(--s2);font-size:11px;color:var(--ld-faint)}',
    '.ld-foot span{font-family:var(--ld-mono)}',
    '@media (max-width:820px){.ld-page{padding:var(--s4) var(--s3) var(--s6)}.ld-title{font-size:24px}.ld-sourcebar{grid-template-columns:1fr}.ld-row{grid-template-columns:1fr;gap:var(--s3)}.ld-row-head{margin-top:var(--s1)}}',
    '@media print{body{background:#fff}.ld-page{max-width:none;padding:0}.ld-head{border:none;padding:0 0 var(--s4)}.ld-row{break-inside:avoid;border-color:#ccc}.ld-stamp{color:#17429f}.ld-frame-missing{background:#fafafa}.ld-foot{color:#555}}',
  ].join('\n')
}

export function renderPage(model) {
  const title = model.title || '未命名讲座'
  const rows = Array.isArray(model.rows) ? model.rows : []
  const sources = Array.isArray(model.sources) ? model.sources : gradeSources([], rows)
  const notices = Array.isArray(model.notices) ? model.notices : []
  const meta = []
  if (model.course) meta.push('课程 <b>' + escapeHtml(model.course) + '</b>')
  if (model.lecturer) meta.push('讲师 <b>' + escapeHtml(model.lecturer) + '</b>')
  if (model.capturedAt) meta.push('素材抓取 <b>' + escapeHtml(model.capturedAt) + '</b>')
  if (model.replayUrl) meta.push('回放 <b>' + escapeHtml(shortUrl(model.replayUrl)) + '</b>')
  const body = rows.length === 0
    ? [
      '<section class="ld-empty">',
      '<h2>没有可对齐的素材</h2>',
      '<p>字幕与幻灯片帧都没有抓到。这个页面不会用占位图或编造内容填满它。</p>',
      '<p>先在同目录放一份 <code>captions.vtt</code> 或 <code>captions.srt</code>，再重新生成。</p>',
      '</section>',
    ].join('')
    : '<ol class="ld-rows">' + rows.map(rowCell).join('') + '</ol>'

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + escapeHtml(title) + ' · 双栏对齐页</title>',
    '<meta name="generator" content="dsh-lecture-dual ' + escapeAttr(VERSION) + '">',
    '<style>',
    buildCss(),
    '</style>',
    '</head>',
    '<body>',
    '<div class="ld-page">',
    '<header class="ld-head">',
    '<div class="ld-kicker">Lecture Dual · 双栏对齐页</div>',
    '<div class="ld-head-top"><h1 class="ld-title">' + escapeHtml(title) + '</h1>',
    model.sample ? '<div class="ld-sample">合成样例 · 非真实课堂</div>' : '',
    '</div>',
    model.subtitle ? '<p class="ld-sub">' + escapeHtml(model.subtitle) + '</p>' : '',
    meta.length ? '<div class="ld-meta">' + meta.join('<span aria-hidden="true">·</span>') + '</div>' : '',
    '<div class="ld-sourcebar" role="group" aria-label="来源分级">' + sourceBar(sources) + '</div>',
    '</header>',
    notices.length
      ? '<ul class="ld-notices">' + notices.map((notice) => '<li class="ld-notice"><span class="ld-notice-mark" aria-hidden="true">/</span><span>' + escapeHtml(notice) + '</span></li>').join('') + '</ul>'
      : '',
    '<main>' + body + '</main>',
    '<footer class="ld-foot">',
    '<span>构建 ' + escapeHtml(model.builtAt || '') + ' · v' + escapeHtml(VERSION) + '</span>',
    '<span>素材 ' + escapeHtml(model.bundleRel || '') + '</span>',
    '<span>只重排已有素材，不改变来源事实</span>',
    '</footer>',
    '</div>',
    '</body>',
    '</html>',
  ].join('\n')
}

function shortUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.host + parsed.pathname + (parsed.search ? '?…' : '')
  } catch (error) {
    return String(url).slice(0, 96)
  }
}

// ---- bundle -> page -------------------------------------------------------

function safeRelative(root, child, label) {
  if (typeof child !== 'string' || child.trim().length === 0) {
    throw fail('BAD_PATH', label + ' 必须是相对路径')
  }
  if (isAbsolute(child)) throw fail('OUTSIDE_WORKSPACE', label + ' 不能是绝对路径')
  const resolved = resolve(root, child)
  assertInside(root, resolved, label)
  return resolved
}

export function resolveInside(root, child, label) {
  return safeRelative(root, child, label || '路径')
}

function assertInside(root, target, label) {
  const rel = relative(root, target)
  if (rel === '' || rel === '.') return
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw fail('OUTSIDE_WORKSPACE', label + ' 超出了工作区')
  }
}

function realOrSelf(path) {
  try {
    return realpathSync(path)
  } catch (error) {
    return path
  }
}

function readJson(path, code, label) {
  try {
    return JSON.parse(stripBom(readFileSync(path, 'utf8')))
  } catch (error) {
    if (error && error.code === 'ENOENT') throw fail(code, label + ' 不存在：' + basename(path))
    throw fail(code, label + ' 不是合法 JSON：' + basename(path))
  }
}

function detectFile(bundleDir, names) {
  for (const name of names) {
    const path = join(bundleDir, name)
    if (existsSync(path) && statSync(path).isFile()) return path
  }
  return null
}

function slugify(value) {
  const ascii = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return ascii.length > 0 ? ascii : 'lecture'
}

// Build one page from a lecture bundle. Everything is read from the bundle and
// written under <workspace>/.dsh-lecture-dual/pages/<id>/. A frame image is
// copied only after its file exists and its extension is on the still-image
// allowlist; anything else becomes a missing frame, never a substituted image.
export function buildPage(input) {
  const options = Object.assign({}, input || {})
  const workspace = resolve(options.workspace || process.cwd())
  assertInside(workspace, realOrSelf(workspace), 'workspace')
  const bundleDir = resolve(options.bundleDir || '')
  assertInside(workspace, realOrSelf(bundleDir), '讲义素材目录')
  if (realOrSelf(bundleDir) !== resolve(bundleDir)) {
    // A symlinked bundle is allowed only when its real target stays inside.
    assertInside(realOrSelf(workspace), realOrSelf(bundleDir), '讲义素材目录')
  }
  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    throw fail('NO_BUNDLE', '讲义素材目录不存在：' + basename(bundleDir))
  }
  const manifestPath = join(bundleDir, 'lecture.json')
  if (!existsSync(manifestPath)) throw fail('NO_MANIFEST', '讲义素材目录缺少 lecture.json')
  const manifest = readJson(manifestPath, 'BAD_MANIFEST', 'lecture.json')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw fail('BAD_MANIFEST', 'lecture.json 必须是对象')
  }
  const title = typeof manifest.title === 'string' && manifest.title.trim().length > 0
    ? manifest.title.trim()
    : basename(bundleDir)
  const replayUrl = typeof manifest.replayUrl === 'string' ? manifest.replayUrl.trim() : ''
  const settings = Object.assign({}, DEFAULT_OPTIONS, options, { replayUrl: replayUrl })
  const builtAt = new Date().toISOString()
  const bundleRel = relative(workspace, bundleDir).split('\\').join('/')

  // Captions: explicit path or the two conventional filenames.
  let cues = []
  let captionError = ''
  const warnings = []
  const captionsPath = typeof manifest.captions === 'string' && manifest.captions.trim().length > 0
    ? safeRelative(bundleDir, manifest.captions, 'captions')
    : detectFile(bundleDir, ['captions.vtt', 'captions.srt', 'transcript.vtt', 'transcript.srt'])
  if (captionsPath) {
    if (!existsSync(captionsPath)) {
      captionError = '字幕文件不存在：' + basename(captionsPath)
    } else {
      const text = readFileSync(captionsPath, 'utf8')
      const parsed = parseCaptions(text, extname(captionsPath).toLowerCase())
      cues = parsed.cues
    }
  }

  // Frames: declarations from frames.json, images resolved against the bundle.
  const framesPath = typeof manifest.frames === 'string' && manifest.frames.trim().length > 0
    ? safeRelative(bundleDir, manifest.frames, 'frames')
    : detectFile(bundleDir, ['frames.json', 'slides.json'])
  let declaredFrames = []
  if (framesPath && existsSync(framesPath)) {
    const parsed = readJson(framesPath, 'BAD_FRAMES', 'frames.json')
    declaredFrames = normalizeFrames(parsed)
  } else if (framesPath) {
    warnings.push('帧清单不存在：' + basename(framesPath))
  }
  const frameCount = declaredFrames.length

  // Notes overrides: optional, keyed by the first cue time of a paragraph.
  let notes = []
  const notesPath = typeof manifest.notes === 'string' && manifest.notes.trim().length > 0
    ? safeRelative(bundleDir, manifest.notes, 'notes')
    : detectFile(bundleDir, ['notes.json'])
  if (notesPath && existsSync(notesPath)) {
    const parsed = readJson(notesPath, 'BAD_NOTES', 'notes.json')
    const entries = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.notes) ? parsed.notes : []
    notes = entries.filter((entry) => entry && parseTime(entry.at) !== null && typeof entry.text === 'string')
  }

  const id = slugify(title) + '-' + createHash('sha1').update(bundleRel + '\n' + title).digest('hex').slice(0, 8)
  const pageDir = typeof options.outputDir === 'string' && options.outputDir.length > 0
    ? resolveInside(workspace, options.outputDir, '输出目录')
    : join(workspace, PAGE_ROOT, 'pages', id)
  const framesDir = join(pageDir, 'frames')
  mkdirSync(framesDir, { recursive: true })

  // Resolve and copy frames. Missing file, bad extension, unreadable file or
  // copy failure all end in the same place: an empty frame box.
  const resolvedFrames = declaredFrames.map((frame, index) => {
    if (frame.image === null) {
      return { at: frame.at, label: frame.label, status: 'missing', src: null, reason: frame.note || (frame.needsLogin ? '需 ZJU 登录，未抓取' : '未抓取') }
    }
    let source
    try {
      source = safeRelative(bundleDir, frame.image, '幻灯片图片')
    } catch (error) {
      warnings.push('第 ' + (index + 1) + ' 帧图片路径被拒绝：' + error.message)
      return { at: frame.at, label: frame.label, status: 'missing', src: null, reason: '图片路径不在素材目录内，按未抓取处理' }
    }
    const ext = extname(source).toLowerCase()
    if (!IMAGE_EXT.has(ext) || !existsSync(source) || !statSync(source).isFile()) {
      return { at: frame.at, label: frame.label, status: 'missing', src: null, reason: frame.note || '声明了图片但文件不存在或不是静态图片，未补图' }
    }
    const targetName = 'frame-' + String(index + 1).padStart(2, '0') + ext
    try {
      copyFileSync(source, join(framesDir, targetName))
      return { at: frame.at, label: frame.label, status: 'captured', src: 'frames/' + targetName, reason: '' }
    } catch (error) {
      warnings.push('第 ' + (index + 1) + ' 帧复制失败：' + error.message)
      return { at: frame.at, label: frame.label, status: 'missing', src: null, reason: '图片复制失败，按未抓取处理' }
    }
  })

  const rows = buildRows(cues, resolvedFrames, Object.assign({}, settings, { notes: notes }))
  const sources = gradeSources(cues, rows)
  if (captionError) warnings.push(captionError)

  const stats = {
    cues: cues.length,
    rows: rows.length,
    framesDeclared: frameCount,
    framesCaptured: resolvedFrames.filter((frame) => frame.status === 'captured').length,
    framesMissing: resolvedFrames.filter((frame) => frame.status !== 'captured').length,
    notes: rows.reduce((total, row) => total + row.notes.length, 0),
  }

  const notices = []
  if (manifest.sample === true) {
    notices.push('合成样例：字幕、幻灯片与链接都是为演示排版而造的素材，不对应任何真实课程、教师或课堂。')
  }
  notices.push('空框表示该时段幻灯片未抓到，不是加载失败；本页从不生成、重画或补拍替代幻灯片。')
  notices.push('每段时间戳会拼进回放地址的 t= 秒参数；平台是否识别这个参数未经核实，跳转失败时请手动定位。')
  if (manifest.notice) notices.push(String(manifest.notice))
  if (captionError) notices.push(captionError)

  const model = {
    title: title,
    subtitle: typeof manifest.subtitle === 'string' ? manifest.subtitle : '',
    course: typeof manifest.course === 'string' ? manifest.course : '',
    lecturer: typeof manifest.lecturer === 'string' ? manifest.lecturer : '',
    capturedAt: typeof manifest.capturedAt === 'string' ? manifest.capturedAt : '',
    replayUrl: replayUrl,
    sample: manifest.sample === true,
    bundleRel: bundleRel,
    builtAt: builtAt,
    sources: sources,
    rows: rows,
    notices: notices,
  }
  const html = renderPage(model)
  writeFileSync(join(pageDir, 'index.html'), html, 'utf8')

  const summary = {
    id: id,
    title: title,
    bundleRel: bundleRel,
    builtAt: builtAt,
    rows: stats.rows,
    notes: stats.notes,
    framesDeclared: stats.framesDeclared,
    framesCaptured: stats.framesCaptured,
    framesMissing: stats.framesMissing,
    sources: sources,
    href: '/dsh-lecture-dual/pages/' + id + '/',
  }
  writeFileSync(join(pageDir, 'page.json'), JSON.stringify(summary, null, 2), 'utf8')
  return {
    id: id,
    dir: pageDir,
    htmlPath: join(pageDir, 'index.html'),
    page: summary,
    stats: stats,
    sources: sources,
    warnings: warnings,
  }
}

// State panel data: every page.json under the workspace page root, newest first.
export function listPages(workspace, limit) {
  const root = join(resolve(workspace), PAGE_ROOT, 'pages')
  if (!existsSync(root)) return []
  const pages = []
  for (const name of readdirSync(root)) {
    const file = join(root, name, 'page.json')
    if (!existsSync(file)) continue
    try {
      const page = JSON.parse(stripBom(readFileSync(file, 'utf8')))
      if (page && typeof page.id === 'string') pages.push(page)
    } catch (error) {
      // A half-written page.json must not break the panel.
    }
  }
  pages.sort((a, b) => String(b.builtAt).localeCompare(String(a.builtAt)))
  return pages.slice(0, Number.isInteger(limit) && limit > 0 ? limit : 40)
}

export { IMAGE_EXT }
