/**
 * Tells the model when to look memory up itself. Injected at SessionStart / PreCompact only,
 * because automatic recall runs once per session and everything after that is pulled.
 * Naming the moments matters: a generic "search when relevant" is rarely acted on, while
 * naming them raised the agent's search rate from 32% to 72% of turns in Hindsight's eval.
 */
export function renderPullGuide(cli: string): string {
  return [
    '## 记忆查询 (so-memory)',
    '会话开始时已自动注入一次记忆，之后不会再自动注入。下面这些时刻先查再动手：',
    '- 用户报告 bug、报错或结果不对',
    '- 要写或改测试',
    '- 要实现新功能或改动已有设计',
    '- 用户问“为什么”或“还剩什么”',
    '- 提交代码之前',
    `查询：\`${cli} recall "<一句具体的问题>"\``,
    `看正文：上面带 [ref:ID] 的条目只有摘要，用 \`${cli} get ID\` 取完整内容。`,
    '没有命中就直接继续，不要反复换词重试。',
  ].join('\n');
}
