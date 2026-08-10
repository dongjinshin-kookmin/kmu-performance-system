-- Stage 5 (A) — PUBLIC_DEMO 역할(비식별 공개 데모) 시드.
-- 규율: 트랜잭션문 금지(migrate.mjs 가 파일 전체를 BEGIN/COMMIT). PRAGMA 는 트랜잭션 내 no-op(무해).
-- 캐논: src/lib/rbac.ts(ROLES.PUBLIC_DEMO scope=ORG_ALL) · src/generator/roleModel.ts(ROLE_PERMISSIONS.PUBLIC_DEMO=["ORG_ALL_READ"]).
-- 멱등: INSERT OR IGNORE + permissions 백필(기본 '[]' 만 갱신). role_id 11 은 005(9,10)·seed(1~8) 와 비충돌.
PRAGMA foreign_keys = ON;
INSERT OR IGNORE INTO role (role_id,role_code,role_name,scope) VALUES (11,'PUBLIC_DEMO','공개 데모(비식별)','ORG_ALL');
UPDATE role SET permissions='["ORG_ALL_READ"]' WHERE role_code='PUBLIC_DEMO' AND permissions IN ('[]','');
