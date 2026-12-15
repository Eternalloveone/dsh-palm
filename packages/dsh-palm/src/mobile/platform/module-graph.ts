// 模块图：用 @babel/parser 读真实 import 关系，替代正则扫描。
// 覆盖正则漏掉的四种形态：动态 import()、export *、路径别名、import type。
// 2026-12-15：typescript 7 的包入口不再导出 compiler API（createSourceFile 等）；
// 这里用 Babel 的 TS/JSX parser 拿同一份 AST 语义（architecture 测试的依赖图）。
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parse } from '@babel/parser'

export interface ModuleEdge {
  /** 发起方（相对仓库根，POSIX 分隔） */
  from: string
  /** 目标（相对仓库根，POSIX 分隔；无法解析时为原始说明符） */
  to: string
  /** 形态：static / type-only / dynamic / re-export */
  kind: 'static' | 'type-only' | 'dynamic' | 're-export'
  /** 是否解析到了真实文件 */
  resolved: boolean
}

const CANDIDATE_SUFFIX = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 把相对/别名说明符解析成仓库内绝对路径；解析不到返回 null。 */
export function resolveSpecifier(
  specifier: string,
  fromFile: string,
  rootDir: string,
  aliases: Record<string, string> = {},
): string | null {
  let base: string
  if (specifier.startsWith('.')) {
    base = resolve(dirname(fromFile), specifier)
  } else {
    const hit = Object.keys(aliases).find(prefix => specifier === prefix || specifier.startsWith(`${prefix}/`))
    if (!hit) return null
    base = join(rootDir, aliases[hit], specifier.slice(hit.length))
  }
  for (const suffix of CANDIDATE_SUFFIX) {
    const path = `${base}${suffix}`
    if (existsSync(path) && !path.endsWith('/')) return path
  }
  return null
}

/** Babel AST 的最小结构（只用到 type 与若干语法字段）。 */
interface AstNode {
  type: string
  [key: string]: unknown
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'

const stringLiteral = (value: unknown): string | undefined => {
  if (!isAstNode(value) || value.type !== 'StringLiteral') return undefined
  return typeof value.value === 'string' ? value.value : undefined
}

/** 递归走 Babel AST（跳过 loc/range 等非语法字段）。 */
function walkAst(node: AstNode, visit: (node: AstNode) => void): void {
  visit(node)
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'range') continue
    if (Array.isArray(value)) {
      for (const child of value) if (isAstNode(child)) walkAst(child, visit)
    } else if (isAstNode(value)) {
      walkAst(value, visit)
    }
  }
}

/** 读一个文件的全部出边。 */
export function edgesOf(file: string, rootDir: string, aliases: Record<string, string> = {}): ModuleEdge[] {
  const plugins: Array<'typescript' | 'jsx'> = file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript']
  const ast = parse(readFileSync(file, 'utf8'), { sourceType: 'module', plugins })
  const edges: ModuleEdge[] = []
  const push = (specifier: string, kind: ModuleEdge['kind']) => {
    const abs = resolveSpecifier(specifier, file, rootDir, aliases)
    edges.push({
      from: toPosix(relativeTo(rootDir, file)),
      to: abs ? toPosix(relativeTo(rootDir, abs)) : specifier,
      kind,
      resolved: abs !== null,
    })
  }

  walkAst(ast as unknown as AstNode, (node) => {
    // import x from 'y' / import 'y'
    if (node.type === 'ImportDeclaration') {
      const specifier = stringLiteral(node.source)
      if (specifier === undefined) return
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers.filter(isAstNode) : []
      const named = specifiers.filter(item => item.type === 'ImportSpecifier')
      const typeOnly = node.importKind === 'type' || (named.length > 0 && named.every(item => item.importKind === 'type'))
      push(specifier, typeOnly ? 'type-only' : 'static')
      return
    }
    // export * from 'y' / export { x } from 'y'
    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const specifier = stringLiteral(node.source)
      if (specifier !== undefined) push(specifier, node.exportKind === 'type' ? 'type-only' : 're-export')
      return
    }
    // await import('y') / require('y')  （只认动态 import，与原 TS AST 实现一致）
    if (node.type === 'CallExpression') {
      const callee = node.callee
      const args = Array.isArray(node.arguments) ? node.arguments : []
      const specifier = args.length > 0 ? stringLiteral(args[0]) : undefined
      if (isAstNode(callee) && callee.type === 'Import' && specifier !== undefined) push(specifier, 'dynamic')
    }
  })
  return edges
}

function relativeTo(root: string, abs: string): string {
  const r = resolve(root)
  const a = resolve(abs)
  return a.startsWith(r) ? a.slice(r.length + 1) : a
}

/** 递归收全图（文件 → 出边），用于"某目录不得依赖某模块"这类断言。 */
export function buildGraph(
  entryFiles: string[],
  rootDir: string,
  aliases: Record<string, string> = {},
): { edges: ModuleEdge[]; files: Set<string> } {
  const seen = new Set<string>()
  const edges: ModuleEdge[] = []
  const queue = [...entryFiles]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const edge of edgesOf(file, rootDir, aliases)) {
      edges.push(edge)
      if (edge.resolved) queue.push(resolve(rootDir, edge.to))
    }
  }
  return { edges, files: new Set([...seen].map(f => toPosix(relativeTo(rootDir, f)))) }
}

/** 便捷判定：某些文件是否（直接或间接）依赖了匹配的模块。 */
export function dependsOn(edges: ModuleEdge[], fromPattern: RegExp, toPattern: RegExp): ModuleEdge[] {
  return edges.filter(e => fromPattern.test(e.from) && toPattern.test(e.to))
}

/**
 * 找强连通分量（Tarjan），返回长度 ≥ 2 的环，以及指向自身的自环。
 * 只统计 resolved 的边，按 `to`/`from` 的仓库相对路径建图。
 */
export function findCycles(edges: ModuleEdge[], options: { includeTypeOnly?: boolean } = {}): string[][] {
  const adj = new Map<string, string[]>()
  for (const edge of edges) {
    if (!edge.resolved) continue
    // 类型边不构成运行时环：TS 允许双向 type 引用，打包后无副作用。
    if (edge.kind === 'type-only' && options.includeTypeOnly !== true) continue
    const list = adj.get(edge.from) ?? []
    list.push(edge.to)
    adj.set(edge.from, list)
    if (!adj.has(edge.to)) adj.set(edge.to, [])
  }

  let index = 0
  const indices = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []

  const strongConnect = (node: string) => {
    indices.set(node, index)
    low.set(node, index)
    index += 1
    stack.push(node)
    onStack.add(node)

    for (const next of adj.get(node) ?? []) {
      if (next === node) {
        cycles.push([node])
        continue
      }
      if (!indices.has(next)) {
        strongConnect(next)
        low.set(node, Math.min(low.get(node)!, low.get(next)!))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, indices.get(next)!))
      }
    }

    if (low.get(node) === indices.get(node)) {
      const component: string[] = []
      let member: string
      do {
        member = stack.pop()!
        onStack.delete(member)
        component.push(member)
      } while (member !== node)
      if (component.length > 1) cycles.push(component.sort())
    }
  }

  for (const node of adj.keys()) {
    if (!indices.has(node)) strongConnect(node)
  }
  return cycles
}
