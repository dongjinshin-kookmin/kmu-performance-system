/**
 * Stage 1 시간축 — term_id 귀속규칙 단일 정본(Single Source of Truth).
 * 교원(period<10000, 연도)·직원(period>=10000, 학기/반기) 양경로를 하나로 수렴.
 * 백필 SQL(002 E)·생성기 writeback·validate 왕복검사(y)가 모두 이 규칙을 참조한다.
 */

/**
 * 실적의 학기 귀속(term_id) 산출.
 * - 직원(period_id>=10000): period 자체가 학기(반기)이므로 그대로 반환.
 * - 교원(period_id<10000): occurred_on 월로 학기 판정. 3~8월=1학기, 9~12월=2학기,
 *   1~2월=직전 연도 가을학기(스필오버). 일자 없으면 미배정(null).
 */
export function termIdFromDate(occurredOn: string | null, periodId: number): number | null {
  if (periodId >= 10000) return periodId;              // 직원: period=학기(반기)
  if (!occurredOn) return null;                        // 교원 무일자: 미배정
  const y = parseInt(occurredOn.slice(0, 4), 10), m = parseInt(occurredOn.slice(5, 7), 10);
  if (m >= 3 && m <= 8) return y * 10 + 1;
  if (m >= 9 && m <= 12) return y * 10 + 2;
  if (m === 1 || m === 2) return (y - 1) * 10 + 2;     // 가을학기 스필오버
  return null;
}

/**
 * 실적 유형별 기본 귀속 기준일(date_basis) 라벨. 일자 없으면 UNKNOWN.
 * 논문=게재확정(PUBLISHED)·연구비=선정(AWARDED)·특허/기술이전=등록(REGISTERED).
 */
export function defaultDateBasis(activityType: string, occurredOn: string | null): string {
  if (!occurredOn) return "UNKNOWN";
  return activityType === "PAPER" ? "PUBLISHED"
    : activityType === "GRANT" ? "AWARDED"
    : (activityType === "IP" || activityType === "TECH_TRANSFER") ? "REGISTERED" : "UNKNOWN";
}
