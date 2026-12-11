/** 极简事件总线：core 内部任何模块都能 emit，rpc 层统一转成 NDJSON 事件推给界面。 */

export type EventSink = (event: string, data: any) => void;

const sinks = new Set<EventSink>();

export function onEvent(fn: EventSink): () => void {
  sinks.add(fn);
  return () => { sinks.delete(fn); };
}

export function emit(event: string, data: any): void {
  for (const fn of sinks) {
    try { fn(event, data); } catch { /* 单个订阅者出错不影响别人 */ }
  }
}
