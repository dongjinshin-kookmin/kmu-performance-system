/**
 * Stage 1 시간축 — as-of 단일 진입점.
 * 시스템의 "현재 시각"은 반드시 getAsOf()를 통해서만 읽는다(서버시계 직접 참조 금지).
 * system_setting.as_of_override 가 비면 서버시계, 값이 있으면 그 날짜로 고정(데모·회고 재현용).
 * validate (x)가 src/lib/**·app/**·src/components/** 전역에서 new Date( 사용을 이 파일 외 0건으로 강제한다.
 */
import { getDb } from "./db";

export function getAsOf(): Date {                                    // /* asof-exempt */ 유일 new Date 허용지점
  const r = getDb().prepare("SELECT value FROM system_setting WHERE key='as_of_override'").get() as { value: string | null } | undefined;
  if (r?.value) { const d = new Date(r.value); if (!isNaN(+d)) return d; }
  return new Date();
}

export const asOfISO = () => getAsOf().toISOString().slice(0, 10);

export type CycleStatus = "PLANNED" | "OPEN" | "OVERDUE" | "CLOSED";

/** 저장 상태 + 개폐 창(open/close) + as-of 로 유효 상태를 계산. CLOSED는 종국 상태(우선). */
export function effectiveStatus(stored: string, openAt: string | null, closeAt: string | null, asOf = asOfISO()): CycleStatus {
  if (stored === "CLOSED") return "CLOSED";
  if (openAt && asOf < openAt) return "PLANNED";
  if (closeAt && asOf > closeAt) return "OVERDUE";
  return "OPEN";
}
