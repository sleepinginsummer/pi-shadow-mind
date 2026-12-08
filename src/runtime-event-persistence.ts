// 高频“未执行”诊断只保留在有界 recentEvents；会话文件保留真实状态和运行轨迹。
const TRANSIENT_KINDS = new Set(["heartbeat-skipped", "final-response-skipped"]);

export function shouldPersistRuntimeEvent(kind: string): boolean {
  return !TRANSIENT_KINDS.has(kind);
}
