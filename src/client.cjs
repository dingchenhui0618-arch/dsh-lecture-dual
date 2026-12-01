// Client half of dsh-lecture-dual: the 双栏页 Tab in the conversation view.
//
// Must stay CommonJS — the build wraps this in window.__ModuleLoader__.load()
// and React is supplied by the harness.
//
// This side is deliberately thin: it reads state, asks the host to build a
// bundle, and links to the generated page. All filesystem and workspace
// boundary logic lives on the host.

const React = require('react')
const h = React.createElement
const CSS = require('./client-css.cjs')

const API = '/dsh-lecture-dual'
const POLL_MS = 2000

let snap = { data: null, error: '', at: 0 }
const listeners = new Set()
let timer = null

function emit() {
  Array.from(listeners).forEach(function (fn) {
    try {
      fn(snap)
    } catch (error) {
      if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-lecture-dual] listener failed', error)
    }
  })
}

function load() {
  fetch(API + '/state', { headers: { accept: 'application/json' } })
    .then(function (res) { return res.json() })
    .then(function (data) {
      snap = { data: data, error: '', at: Date.now() }
      emit()
    })
    .catch(function (error) {
      snap = { data: snap.data, error: String((error && error.message) || error), at: Date.now() }
      emit()
    })
}

function postBuild(bundle) {
  return fetch(API + '/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bundle: bundle }),
  }).then(function (res) { return res.json() })
}

function subscribe(fn) {
  listeners.add(fn)
  if (timer === null) {
    load()
    timer = setInterval(load, POLL_MS)
  }
  fn(snap)
  return function () {
    listeners.delete(fn)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

function clock(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso || '')
  const pad = function (n) { return n < 10 ? '0' + n : String(n) }
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function Grade(props) {
  const tone = props.tone
  return h('div', { className: 'ldc-grade-item ' + tone },
    h('div', { className: 'ldc-grade-top' },
      h('span', { className: 'ldc-grade-label' }, props.label),
      h('span', { className: 'ldc-grade-channel' }, props.channel),
    ),
    h('div', { className: 'ldc-grade-note' }, props.note),
  )
}

function PageRow(props) {
  const page = props.page
  const missing = page.framesMissing > 0 ? ' · 缺 ' + page.framesMissing + ' 帧' : ''
  return h('div', { className: 'ldc-page' },
    h('div', { className: 'ldc-page-main' },
      h('p', { className: 'ldc-page-title' }, page.title || page.id),
      h('div', { className: 'ldc-page-meta' },
        clock(page.builtAt) + ' · ' + String(page.rows || 0) + ' 行 / ' + String(page.notes || 0) + ' 段笔记' + missing,
      ),
    ),
    h('a', { className: 'ldc-open', href: page.href || '#', target: '_blank', rel: 'noopener noreferrer' }, '打开'),
  )
}

function LectureDualView() {
  const [state, setState] = React.useState(snap)
  const [draft, setDraft] = React.useState('')
  const [draftTouched, setDraftTouched] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [result, setResult] = React.useState(null)
  const [resultError, setResultError] = React.useState('')

  React.useEffect(function () {
    const unsubscribe = subscribe(setState)
    return function () { unsubscribe() }
  }, [])

  const data = state.data
  const pages = (data && data.pages) || []

  React.useEffect(function () {
    if (!draftTouched && data && typeof data.defaultBundle === 'string') setDraft(data.defaultBundle)
  }, [data, draftTouched])

  function submit() {
    const bundle = String(draft || '').trim()
    if (bundle.length === 0) {
      setResult(null)
      setResultError('先填讲义素材目录（工作区内相对路径）。')
      return
    }
    setBusy(true)
    setResultError('')
    setResult(null)
    postBuild(bundle)
      .then(function (payload) {
        if (!payload || payload.ok !== true) {
          setResultError((payload && (payload.error || payload.code)) || '构建失败')
          return
        }
        setResult(payload)
        load()
      })
      .catch(function (error) {
        setResultError(String((error && error.message) || error))
      })
      .then(function () { setBusy(false) })
  }

  const grades = (data && data.grading) || [
    { id: 'transcript', label: '字幕', channel: '公开抓取' },
    { id: 'slides', label: '幻灯片', channel: '需 ZJU 登录' },
    { id: 'jump', label: '回看链接', channel: 'URL 追加 t= 秒', note: '平台支持性未核实' },
  ]
  const gradeTone = { transcript: 'tone-ok', slides: 'tone-gap', jump: 'tone-note' }
  const gradeNote = {
    transcript: '来自公开字幕；缺失时右栏留白',
    slides: '未抓到的帧留空框，从不补图',
    jump: '每条笔记带 mm:ss 链接',
  }

  return h('div', { className: 'ldc-root' },
    h('div', { className: 'ldc-head' },
      h('div', { className: 'ldc-title-wrap' },
        h('h3', { className: 'ldc-title' }, '双栏对齐页'),
        h('p', { className: 'ldc-sub' }, '左栏幻灯片帧，右栏逐段笔记；每段带 mm:ss 回看链接'),
      ),
      h('div', { className: 'ldc-spacer' }),
      h('button', { className: 'ldc-btn', type: 'button', onClick: function () { load() } }, '刷新'),
    ),

    h('div', { className: 'ldc-grade' },
      grades.map(function (grade) {
        return h(Grade, {
          key: grade.id,
          label: grade.label,
          channel: grade.channel,
          note: grade.note || gradeNote[grade.id] || '',
          tone: gradeTone[grade.id] || 'tone-note',
        })
      }),
    ),

    state.error ? h('div', { className: 'ldc-result err' }, '与 host 通信失败：' + state.error) : null,

    h('div', { className: 'ldc-form' },
      h('label', { className: 'ldc-label', htmlFor: 'ldc-bundle' }, '讲义素材目录（工作区内相对路径）'),
      h('div', { className: 'ldc-form-row' },
        h('input', {
          id: 'ldc-bundle',
          className: 'ldc-input',
          type: 'text',
          value: draft,
          spellCheck: false,
          placeholder: '例：examples/demo-bundle',
          onChange: function (event) {
            setDraftTouched(true)
            setDraft(event.target.value)
          },
          onKeyDown: function (event) {
            if (event.key === 'Enter') submit()
          },
        }),
        h('button', { className: 'ldc-btn ldc-btn-primary', type: 'button', onClick: submit, disabled: busy }, busy ? '生成中' : '生成'),
      ),
      h('p', { className: 'ldc-hint' }, '目录需含 lecture.json；字幕读 captions.vtt / .srt，帧读 frames.json。输出在 .dsh-lecture-dual/pages/ 下。'),
    ),

    resultError ? h('div', { className: 'ldc-result err' }, h('b', null, '失败'), h('span', null, resultError)) : null,
    result ? h('div', { className: 'ldc-result ok' },
      h('b', null, '已生成'),
      h('span', null, result.page && result.page.title || ''),
      h('span', { className: 'ldc-result-meta' }, String(result.stats && result.stats.rows || 0) + ' 行 · ' + String(result.stats && result.stats.framesMissing || 0) + ' 帧留空'),
      result.page ? h('a', { className: 'ldc-open', href: result.page.href, target: '_blank', rel: 'noopener noreferrer' }, '打开页面') : null,
    ) : null,
    result && result.warnings && result.warnings.length > 0
      ? h('div', { className: 'ldc-result' }, h('span', { className: 'ldc-warn' }, result.warnings.join(' / ')))
      : null,

    h('div', null,
      h('div', { className: 'ldc-section-head' },
        h('h4', { className: 'ldc-section-title' }, '已生成页面'),
        h('span', { className: 'ldc-section-count' }, String(pages.length) + ' 个'),
      ),
      pages.length === 0
        ? h('div', { className: 'ldc-empty' },
          h('p', { className: 'ldc-empty-title' }, '还没有页面'),
          h('p', null, '把字幕与帧清单放进一个素材目录，生成第一份双栏页。'),
        )
        : h('div', { className: 'ldc-list' }, pages.map(function (page) {
          return h(PageRow, { key: page.id, page: page })
        })),
    ),

    h('div', { className: 'ldc-foot' },
      '页面只重排已有素材：左栏只显示真实抓到的帧，缺帧留空框；页眉固定标注字幕与幻灯片的来源分级。回看链接为回放地址追加 t= 秒，平台是否识别未核实。',
    ),
  )
}

function apply(ctx) {
  ctx.effect(function () {
    return function () {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      listeners.clear()
      snap = { data: null, error: '', at: 0 }
    }
  })

  ctx.effect(function () {
    const style = document.createElement('style')
    style.dataset.plugin = 'dsh-lecture-dual'
    style.textContent = CSS
    document.head.appendChild(style)
    return function () { style.remove() }
  })

  ctx.slots.inject('conversation.view', function () {
    let disposeView
    try {
      disposeView = ctx.slots.register(
        { name: 'conversation.view', id: 'lecture-dual', order: 31, label: '双栏页' },
        LectureDualView,
      )
    } catch (error) {
      disposeView = undefined
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[dsh-lecture-dual] could not register the 双栏页 view', error)
      }
    }
    return typeof disposeView === 'function' ? disposeView : function () {}
  })
}

module.exports = {
  name: 'dsh-lecture-dual',
  inject: ['slots'],
  apply: apply,
}
