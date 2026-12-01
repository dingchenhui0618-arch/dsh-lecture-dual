# dsh-lecture-dual

[![CI](https://github.com/dingchenhui0618-arch/dsh-lecture-dual/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dingchenhui0618-arch/dsh-lecture-dual/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

给 DeepSeek Harness 的**双栏对齐讲义页**：左栏是幻灯片帧，右栏是同一时段的逐段笔记；每段带 `mm:ss` 回看链接。页眉固定标注来源分级，抓不到的帧留空框——**绝不补图**。

> 灵感来自 [chenqianyu486-sys/dsh-zju-lecture-note](https://github.com/chenqianyu486-sys/dsh-zju-lecture-note)（MIT）：它把浙大智云课堂回放整理成 Markdown + Typst PDF。本仓库是独立的思路重写，没有 fork、没有 clone 后修改，也没有搬运它的代码。逐条差异见 [与灵感项目的关系](#与灵感项目的关系)。

## 为什么不是又一份线性笔记

一份看不出「哪段来自字幕、哪块缺图、回不到原视频位置」的 PDF，读起来是心虚的。这个插件只做三件事，但每件都做到可核对：

1. **双栏按时间对齐**：每个幻灯片时间窗是一行；左栏放该窗口抓到的帧，右栏放该窗口的字幕笔记。
2. **每段都能回去**：笔记上的 `mm:ss` 是链接，按 `t=秒` 拼回回放地址；平台是否识别这个参数，页眉直接写「未核实」。
3. **缺什么就写缺什么**：帧文件不存在、扩展名不是静态图片、路径越界、复制失败——全部落成空框，并在统计里计数。页面上不会出现替代图、AI 重绘图或「示意图」。
4. **来源分级固定在页眉**：字幕=公开抓取；幻灯片=需 ZJU 登录；回看链接=`t=` 秒参数、支持性未核实。这些字不随本次抓取成败改写，成功也不冒充成别的高等级来源。

![双栏对齐页：合成样例，三帧抓到、两帧留空](docs/dual-page.png)

> 上图是仓库自带 `examples/demo-bundle` 的真实渲染结果，内容为**合成样例**，不对应任何真实课程、教师或课堂。截图由 `node scripts/demo.mjs` 生成页面后用 Chromium 截取。

## 它是什么、不是什么

**是**：一个素材对齐器与页面渲染器。给它已经抓好的字幕（VTT/SRT）和一份帧清单（含每帧时间与图片路径），它输出一份可独立打开、可打印、无外链依赖的双栏 HTML。

**不是**：不是抓取器。它不登录 ZJU、不请求 `classroom.zju.edu.cn`、不读浏览器 Cookie、不识别视频、不调用模型。字幕和帧从哪来由你（或你已有的抓取流程）负责；本插件只对拿到的素材负责。

这个边界是刻意的：登录、Cookie、平台接口都属于凭据与平台条款风险，不该藏在一个排版插件里。也正因如此，拿不到幻灯片时它只能如实留空——这正是本项目的产品主张。

## 安装

```sh
dsh plugin --profile <你的 profile> add dsh-lecture-dual
```

或从 GitHub 直装：

```sh
dsh plugin --profile <你的 profile> add github:dingchenhui0618-arch/dsh-lecture-dual
```

装好后完全重启 DeepSeek Harness，对话视图里出现「双栏页」Tab。面板里填讲义素材目录（工作区内相对路径），点「生成」，再点「打开页面」看结果。

## 素材目录格式

```
my-lecture/
├── lecture.json        # 必填：标题、回放地址、字幕/帧/笔记清单
├── captions.vtt        # 或 captions.srt；默认自动发现
├── frames.json         # 帧清单；没有就全部留空框
├── notes.json          # 可选：对个别段落用整理后的笔记覆盖字幕原文
└── slides/             # 真实抓到的帧图片；没有就留空
```

`lecture.json`：

```json
{
  "title": "课程标题",
  "subtitle": "可选副标题",
  "course": "课程名",
  "lecturer": "讲师",
  "replayUrl": "https://classroom.zju.edu.cn/livingroom?course_id=...&sub_id=...",
  "capturedAt": "2026-12-01",
  "captions": "captions.vtt",
  "frames": "frames.json",
  "notes": "notes.json",
  "sample": false,
  "notice": "可选：页面顶部追加一句来源说明"
}
```

`frames.json`（时间支持 `"mm:ss"`、`"h:mm:ss"` 或秒数）：

```json
{
  "frames": [
    { "at": "00:00", "image": "slides/slide-01.png", "label": "标题页" },
    { "at": "05:00", "image": null, "note": "需登录，未抓取" }
  ]
}
```

- `image` 指向工作区素材目录内的相对路径；只接受 `.png/.jpg/.jpeg/.webp/.gif/.svg/.avif`。
- 文件不存在、扩展名不在白名单、路径越界、复制失败 → 空框 + 统计里计入 `framesMissing`。
- `image: null` 或 `needsLogin: true` → 空框，说明文字来自 `note`，默认「需 ZJU 登录，未抓取」。

`notes.json`（可选）：按段落起始时间覆盖该段文字，`basis` 会印在笔记上：

```json
{
  "notes": [
    { "at": "05:20", "basis": "transcript-edit", "text": "整理后的段落笔记" }
  ]
}
```

没有覆盖时，笔记正文就是该时段字幕句的机械合并，标记为「字幕原文」。**它不会假装是一段模型总结**——本插件不调用模型。

## 输出

- 页面目录：`<workspace>/.dsh-lecture-dual/pages/<id>/index.html`
- 同一目录的 `page.json`：标题、行数、笔记数、帧数、来源分级，供面板列表使用
- 帧图复制到 `<id>/frames/`；页面用相对路径引用，整目录拷走也能离线打开
- 相同标题与素材路径的重复生成会覆盖同一 `<id>`，不堆垃圾目录

## 来源分级（页眉固定项）

| 栏位 | 渠道 | 状态如何判定 |
| :--- | :--- | :--- |
| 字幕 | 公开抓取 | 解析到至少一条 cue 才是「已抓取」，否则「未抓取」 |
| 幻灯片 | 需 ZJU 登录 | 声明了帧且至少一帧真实落盘才是「已抓取/部分抓取」，否则「未抓取」 |
| 回看链接 | URL 追加 `t= 秒` | 永远显示「未核实」：不声称平台一定识别该参数 |

「幻灯片」这一栏即使当次全部抓到，渠道仍写「需 ZJU 登录」——这是来源事实，不是本次结果。成功也不会把它升格成「公开抓取」。

## 视觉与可读性

- 版式：1180px 内容宽，左帧 300px + 右笔记自适应；间距只用 4/8/12/16/24/32/48 栅格。
- 颜色：近白纸面 `#f6f6f3`、纯白卡片、墨色正文；语义色只用于「已抓取/留空/未核实」三档。
- 字体显式指定：正文思源宋体回退链，UI/时间码思源黑体 + 等宽数字；不依赖联网字体。
- 打印：`@media print` 去掉纸面底色、行不跨页断开；空框打印后仍是空框。

## 开发

```sh
node scripts/build.mjs    # 零依赖构建，产出 lib/
node --test               # 42 个测试
node scripts/demo.mjs     # 构建 examples/demo-bundle，产出预览目录
```

`lib/` 是构建产物且入库（用户装的是预构建版）；改完 `src/` 必须重新 build。CI 会检查 `lib/` 与 `src/` 一致。

测试分两组：`dual` 是纯函数与构建落盘测试（解析、对齐、来源分级、空框、路径越界、页头文案、转义）；`host` 用 stub ctx 驱动真实 `apply()`，钉住路由注册、生成、页面/资源服务、路径穿越拒绝、卸载拆除，以及 webServer 注册失败时仍不拖垮宿主。

## 与灵感项目的关系

灵感来源：[chenqianyu486-sys/dsh-zju-lecture-note](https://github.com/chenqianyu486-sys/dsh-zju-lecture-note)。它是一条完整的 Python + MCP + Typst 抓取/讲义/PDF 链路，本仓库从中借鉴的只有「把回放整理成讲义」这个产品方向，以及它已经暴露的用户缺口：线性成稿里看不出字幕与幻灯片的来源差异，缺帧也不可见。

**具体差异**：

| 维度 | 灵感项目 | 本项目 |
| :--- | :--- | :--- |
| 成稿形态 | 线性 Markdown + Typst 阅读版 PDF（另有填空笔记） | 双栏对齐 HTML：左帧右笔记，同时间窗一行 |
| 时间回看 | 笔记里可能有时间码，但不是每段可点击链接 | 每段笔记一个 `mm:ss` 链接，按 `t=秒` 拼回回放地址 |
| 缺帧表达 | 投影截图 opt-in，成稿里看不出哪块没抓到 | 缺帧固定为空框 + 「未抓取」说明 + 页面统计计数，绝不补图 |
| 来源分级 | 来源信息主要在文档与工具返回里 | 页眉固定三档：字幕公开抓取 / 幻灯片需 ZJU 登录 / 回看参数未核实 |
| 抓取能力 | 自带字幕与投影抓取、登录窗口、Cookie 凭据库 | **不做抓取**，不碰登录与凭据；只渲染已拿到的素材 |
| 排版依赖 | Python + Typst 编译器 + 随包字体/模板 | 零依赖 Node：`node:fs` + 字符串模板，无打包器、无第三方包 |
| 测试 | unittest + Node smoke | `node --test`，42 个用例全在标准库内 |

**没有代码复用**：没有 `gh repo fork`，没有 clone 原仓库后修改，没有整段搬运。本项目仓库从空目录开始，骨架照抄的是用户自己的 [dsh-warden](https://github.com/dingchenhui0618-arch/dsh-warden)（零依赖构建、cordis.patch.yml、host/client 双半区），与原版实现语言、依赖和文件结构都不同。原版 LICENSE 为 MIT，即便将来需要引用某段，也会保留其版权声明；当前没有这样的片段。

## License

MIT。见 [LICENSE](LICENSE)。
