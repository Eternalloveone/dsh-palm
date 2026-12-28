/**
 * FilePreviewSheet: bottom-sheet preview for a file path tapped in the chat.
 *
 * The chat renders file-path tokens as `.file-link` anchors; on the desktop
 * the host opens them with its native opener, but a standalone phone has no
 * such hook — so the tap now reads the file's text back through the
 * `mobile.readFile` RPC and previews it here. Guards are host-side: real
 * regular files only, <=256 KiB, UTF-8 text with no NUL (binary refuses).
 * The body renders Shiki highlighting when the extension maps to a known
 * language, otherwise plain escaped text; a copy button grabs the content.
 */

import { useEffect, useMemo, useState } from 'react'
import { readFile, type FilePreview } from '../api.ts'
import { Sheet } from '../ui/sheet.tsx'
import { copyText } from '../render/code-actions.ts'
import { highlightCodeSync } from '../render/shiki.ts'
import { parseSegments } from '../render/markdown.ts'
import { CodeBlock } from '../render/code-block.tsx'
import { DiffView } from '../render/diff-view.tsx'
import { CopyIcon } from './icons.tsx'
import { Button } from '../ui/primitives.tsx'
/** Extension → shiki language key (best effort; unknown → plain text). */
const EXT_LANG: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
  py: 'py', sh: 'sh', bash: 'sh', zsh: 'sh', json: 'json',
  yaml: 'yaml', yml: 'yaml', html: 'html', xml: 'xml', htm: 'html',
  css: 'css', rs: 'rs', go: 'go', java: 'java', cpp: 'cpp', cc: 'cpp',
  cxx: 'cpp', h: 'cpp', hpp: 'cpp', c: 'c', md: 'md', markdown: 'md',
  sql: 'sql', txt: 'text', log: 'text', gitignore: 'text', toml: 'text',
}

/**
 * 取扩展名，**先剥掉链接尾巴**再判（2026-11-11 真机：正文里的 md 打开是源码）。
 *
 * 聊天里的路径经常带定位尾巴：`docs/x.md#L24`（我按规范给的行号链接）、
 * `x.md?raw`、`report.ts:24` / `report.ts:24-30`。原来的 `lastIndexOf('.')`
 * 会把这些尾巴算进扩展名（`md#l24` / `md?raw` / `md:24`），于是
 * `isMarkdownPath` 判假 → 落到 `<pre>` 源码视图。用户看到的就是「打开是源格式」。
 *
 * Windows 盘符里的冒号不能当行号剥：只有「最后一个冒号后面全是数字」才算 `:24`。
 *
 * @param path - 作者写的路径（可能带 `#L…`、`?…`、`:行号`）
 * @returns 小写扩展名（没有就是空串）
 */
function extensionOf(path: string): string {
  const withoutSuffix = path.replace(/[?#].*$/, '').trim()
  const base = withoutSuffix.split(/[\\/]/).pop() ?? ''
  const withoutLine = base.replace(/:\d+(-\d+)?$/, '')
  const dot = withoutLine.lastIndexOf('.')
  return dot > 0 ? withoutLine.slice(dot + 1).toLowerCase() : ''
}

/**
 * 真正交给宿主去读的路径：剥掉 `#L24`、`?raw`、`:24` 这些**定位尾巴**。
 *
 * 宿主是按磁盘路径读文件的，带着尾巴只会得到 ENOENT —— 于是点开就是
 * 「文件不可读」，而不是内容。渲染用哪个视图另说（见 {@link extensionOf}）。
 *
 * @param path - 用户点进来的原始路径
 * @returns 去掉锚点/行号后的路径
 */
function readPathOf(path: string): string {
  return path.replace(/[?#].*$/, '').replace(/:\d+(-\d+)?$/, '')
}

/** Extension → shiki language key (best effort; unknown → plain text). */
function languageForPath(path: string): string {
  const ext = extensionOf(path)
  if (ext === '') return 'text'
  if (ext === 'gitignore' || ext === 'dockerignore') return 'text'
  return EXT_LANG[ext] ?? 'text'
}

/** True when a file path names a markdown document (rendered, not plain). */
function isMarkdownPath(path: string): boolean {
  const ext = extensionOf(path)
  return ext === 'md' || ext === 'markdown' || ext === 'mdx'
}

/** True when a file path names an HTML document (rendered in a sandbox). */
function isHtmlPath(path: string): boolean {
  const ext = extensionOf(path)
  return ext === 'html' || ext === 'htm'
}

export interface FilePreviewSheetProps {
  /** The file path tapped in the chat (may be relative or absolute). */
  path: string
  /** Owning session id: a relative path resolves against this session's cwd. */
  sessionId: string
  onClose(): void
}

/** Render one file preview sheet with loading / error / content states. */
export function FilePreviewSheet({ path, sessionId, onClose }: FilePreviewSheetProps) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; preview: FilePreview }
  >({ status: 'loading' })
  /**
   * markdown 的两种看法：渲染稿（默认）与源码。
   *
   * 用户 2026-11-11 要的：「打开 md 能切渲染 / 源格式」。默认渲染 —— 手机上读
   * 一份 markdown 就该像文档；要看原文（比如核对表格源码）再点一下切过去。
   * 换文件时复位，别让上一次的选择带到下一份文件。
   */
  const [wrap, setWrap] = useState(true)
  const [sourceView, setSourceView] = useState(false)

  useEffect(() => {
    let alive = true
    setState({ status: 'loading' })
    setSourceView(false)
    setWrap(true)
    readFile(readPathOf(path), sessionId).then(
      (preview) => { if (alive) setState({ status: 'ready', preview }) },
      (error: unknown) => {
        if (!alive) return
        const message = error instanceof Error ? error.message : '文件不可读'
        setState({ status: 'error', message })
      },
    )
    return () => { alive = false }
  }, [path, sessionId])

  const ready = state.status === 'ready' ? state.preview : null
  const isImage = ready?.kind === 'image'
  const markdown = ready !== null && !isImage && isMarkdownPath(ready.path)
  const displayName = ready !== null ? ready.name : (path.split(/[\\/]/).pop() ?? path)

  return (
    <Sheet title={displayName} onClose={onClose}>
      {state.status === 'loading' && (
        <div className="fp-loading">正在读取文件…</div>
      )}
      {state.status === 'error' && (
        <div className="fp-error">{state.message}</div>
      )}
      {ready !== null && (
        <>
          <div className="fp-actions">
            {ready.kind === 'text' && ((!markdown && !isHtmlPath(ready.path)) || sourceView) && (
              <Button type="button" className="file-wrap" aria-pressed={wrap} onClick={() => setWrap(value => !value)}>自动换行</Button>
            )}
            <span className="fp-path" title={ready.path}>{ready.path}</span>
            {markdown && (
              <Button
                type="button"
                className="fp-copy fp-toggle"
                data-role="md-view-toggle"
                data-view={sourceView ? 'source' : 'rendered'}
                onClick={() => { setSourceView(value => !value) }}
              >
                {sourceView ? '预览' : '源码'}
              </Button>
            )}
            {!isImage && (
              <Button type="button" className="fp-copy" onClick={() => { void copyText(ready.text, '已复制文件原文') }}>
                <CopyIcon />
                复制原文
              </Button>
            )}
          </div>
          {isImage ? (
            <div className="fp-image-wrap">
              <img className="fp-image" src={ready.dataUrl} alt={ready.name} draggable={false} />
            </div>
          ) : (
            <div className="fp-document" data-overflow={wrap ? 'wrap' : 'scroll'}>
              <TextPreview path={ready.path} text={ready.text} source={sourceView} />
            </div>
          )}
        </>
      )}
    </Sheet>
  )
}

/**
 * Text preview content: markdown/html/code/plain by extension.
 *
 * @param props.path - 宿主解析后的真实路径（决定按哪种视图渲染）
 * @param props.text - 文件原文
 * @param props.source - 强制源码视图（markdown 的「源码」档）
 */
function TextPreview({ path, text, source = false }: { path: string; text: string; source?: boolean }) {
  const lang = languageForPath(path)
  const highlighted = highlightCodeSync(text, lang)
  const displayName = path.split(/[\\/]/).pop() ?? path
  const markdown = isMarkdownPath(path)
  const htmlDoc = isHtmlPath(path)
  const segments = useMemo(
    () => (markdown && !source ? parseSegments(text) : null),
    [markdown, source, text],
  )

  if (segments !== null) {
    return (
      <div className="chat-md-body fp-md">
        {segments.map(segment => {
          if (segment.kind === 'think') return null
          if (segment.kind === 'html') {
            return <div key={segment.id} className="md-html" dangerouslySetInnerHTML={{ __html: segment.html }} />
          }
          if (segment.kind === 'code') {
            return <CodeBlock key={segment.id} lang={segment.lang} code={segment.code} />
          }
          return <DiffView key={segment.id} text={segment.text} />
        })}
      </div>
    )
  }
  if (htmlDoc) {
    // Sandboxed iframe: markup and inline styles display, scripts inert.
    return (
      <iframe
        className="fp-html"
        sandbox=""
        title={displayName}
        srcDoc={text}
      />
    )
  }
  if (highlighted !== null) {
    return (
      <FpLongText text={text}>
        <div className="fp-body" dangerouslySetInnerHTML={{ __html: highlighted }} />
      </FpLongText>
    )
  }
  return (
    <FpLongText text={text}>
      <pre className="fp-body fp-plain">{text}</pre>
    </FpLongText>
  )
}

/** Fold long plain/code previews (logs, dumps) so the sheet opens readable:
 *  content taller than the fold threshold hides behind a soft gradient with
 *  an 展开全部 toggle — the same "long content" treatment the chat body and
 *  code blocks use. Short files never show the toggle. */
const FP_FOLD_LINES = 60

function FpLongText({ text, children }: { text: string; children: React.ReactNode }) {
  const lineCount = useMemo(() => text.split('\n').length, [text])
  const [expanded, setExpanded] = useState(false)
  const foldable = lineCount > FP_FOLD_LINES
  const folded = foldable && !expanded
  return (
    <>
      <div className={'fp-scroll' + (folded ? ' fp-scroll-folded' : '')}>{children}</div>
      {foldable && (
        <Button
          type="button"
          className="fp-fold-btn"
          onClick={() => { setExpanded(value => !value) }}
        >
          {folded ? `展开全部（共 ${lineCount} 行）` : '收起'}
        </Button>
      )}
    </>
  )
}
