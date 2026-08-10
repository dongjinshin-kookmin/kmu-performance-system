/**
 * 중복제거 키(dedup key) 단일 구현 — 006 러너·007 매칭·validate(ap) 오라클이 공유하는 유일 소스.
 * 캐스케이드(첫 매치 채택): DOI → IP_NO → PROJECT_NO → BIBLIO(issn+년+권+시작쪽) → TITLE_YEAR → null.
 * STRONG = 사실상 유일 식별키(자동 클러스터·무인승격 근거), TITLE_YEAR = 약키(사람 확인 필요).
 *
 * MOCK 한계 정직 반영: 논문=DOI(강), 특허=IP_NO(강, attributes.number), 연구비=TITLE_YEAR(약).
 * 입력 `a` 는 스테이징의 proposed_attributes 로 그대로 직렬화되므로, JSON 왕복 후 재계산이 저장값과 일치한다.
 */
export type DedupKind = "DOI" | "IP_NO" | "PROJECT_NO" | "BIBLIO" | "TITLE_YEAR";

export const STRONG_KINDS: DedupKind[] = ["DOI", "IP_NO", "PROJECT_NO", "BIBLIO"];

/** 제목 정규화: NFC → 소문자 → 공백·문장부호(구두점) 런을 단일 공백으로 축약 → trim. */
export function normalizeTitle(t: string): string {
  return (t ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, " ")
    .trim();
}

function digits(s: string): string {
  return (s ?? "").replace(/\D+/g, "");
}

/**
 * 정규화 속성 → dedup 키. 첫 매치를 채택, 없으면 null.
 * ip_number 는 최상위 `ip_number` 또는 `attributes.number`(특허 원형상) 중 존재하는 것.
 */
export function computeDedupKey(a: any): { key: string; kind: DedupKind } | null {
  if (!a) return null;
  const year = a.year != null ? String(a.year) : null;

  // (1) DOI — 논문 강키
  if (typeof a.doi === "string" && a.doi.trim()) {
    return { key: `DOI:${a.doi.trim().toLowerCase()}`, kind: "DOI" };
  }

  // (2) IP_NO — 특허 강키 (attributes.number 우선 지원)
  const ipRaw = a.ip_number ?? a.attributes?.number ?? null;
  if (ipRaw != null && digits(String(ipRaw))) {
    return { key: `IPNO:${digits(String(ipRaw))}`, kind: "IP_NO" };
  }

  // (3) PROJECT_NO — 과제고유번호 강키 (MOCK NTIS 는 미제공 → 실무 확장 여지)
  if (a.project_no != null && String(a.project_no).trim()) {
    return { key: `PRJ:${String(a.project_no).trim().toLowerCase()}`, kind: "PROJECT_NO" };
  }

  // (4) BIBLIO — 서지 조합키(ISSN+년+권+시작쪽) 강키
  const startPage = a.startPage ?? a.start_page ?? null;
  const vol = a.volume ?? a.vol ?? null;
  if (a.issn && year && vol != null && startPage != null) {
    return { key: `BIB:${String(a.issn).trim().toLowerCase()}|${year}|${vol}|${startPage}`, kind: "BIBLIO" };
  }

  // (5) TITLE_YEAR — 약키(제목+연도)
  if (typeof a.title === "string" && a.title.trim() && year) {
    return { key: `TY:${normalizeTitle(a.title)}|${year}`, kind: "TITLE_YEAR" };
  }

  return null;
}
