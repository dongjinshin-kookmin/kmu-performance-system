import { redirect } from "next/navigation";
import { getSession, ROLES } from "@/lib/rbac";
import { IS_EXPORT } from "@/lib/runtime";
import { ClientRedirect } from "@/components/ClientRedirect";

export default async function Home() {
  // 정적 export: 비식별 공개 데모 → 직원 부서 KPI로 클라이언트 이동
  if (IS_EXPORT) return <ClientRedirect to="/units" />;
  const s = await getSession();
  redirect(ROLES[s.role].landing(s.viewer));
}
