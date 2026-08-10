/** 정적 공개 데모 전용 관리자 쓰기 스텁. */
import type { AdminCommandResult, PerformanceAdminCommand } from "./performance";

export async function mutatePerformanceAdmin(_cmd: PerformanceAdminCommand): Promise<AdminCommandResult> {
  return { ok: false, message: "정적 공개 데모에서는 관리자 쓰기가 비활성화되어 있습니다." };
}
