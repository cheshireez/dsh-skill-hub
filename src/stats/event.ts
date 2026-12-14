/**
 * 统计读取只用到事件的两个字段：`type`（判别串）与 `time`（毫秒时间戳）。
 *
 * 不直接用宿主的 `SessionEvent` 联合类型：`user/message` 与 `tool/call` 的载荷
 * （`data.source` / `data.arguments`）是宿主私有事件契约，dsh 0.3.0 内部就改过
 * 它（`source` 的形状变了），插件跟着声明就会跨版本 typecheck 失败；这里只
 * 做判别读取、`data` 按需窄化，运行时行为与宿主版本无关。
 */
export interface SessionEventLike {
  readonly type: string
  readonly time: number
  readonly data?: unknown
}
