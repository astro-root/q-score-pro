import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actionsFor, type TournamentAction } from "@/lib/permissions";
import type { TournamentMemberRole } from "@/types/database";

/**
 * 問題文・解答は未公開情報。questions が匿名(OBS・公開ページ)から読めない / 直接書き込めない
 * ことを、マイグレーションSQLを読んで保証する。実際のRLSの挙動はPostgres上の検証が別途必要だが、
 * これは「うっかり公開する変更」を検出する安全網。
 */
const dir = path.join(process.cwd(), "supabase", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const MIGRATION = "0017_questions.sql";
const sql = readFileSync(path.join(dir, MIGRATION), "utf8");
const allSql = files.map((f) => ({ f, text: readFileSync(path.join(dir, f), "utf8") }));

const ALL_ROLES: TournamentMemberRole[] = [
  "OWNER", "ADMIN", "QUESTION_MANAGER", "SCORE_OPERATOR", "GRADER", "STREAM_OPERATOR", "VENUE_STAFF", "VIEWER",
];

function rolesInHelper(fn: string): string[] {
  const body = sql.match(new RegExp(`create function public\\.${fn}\\([^)]*\\)[\\s\\S]*?\\$\\$;`));
  if (!body) throw new Error(`${fn} が見つかりません`);
  const array = body[0].match(/array\[([^\]]*)\]/);
  if (!array) throw new Error(`${fn} にロール配列がありません`);
  return [...array[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
}

const rolesAllowing = (a: TournamentAction) => ALL_ROLES.filter((r) => actionsFor(r).includes(a)).sort();

describe("questions の公開範囲 (未公開の問題・解答を守る)", () => {
  it("RLS が有効", () => {
    expect(sql).toMatch(/alter table public\.questions enable row level security/);
  });

  it("anon に権限を与えず、明示的に revoke している", () => {
    expect(sql).toMatch(/revoke all on public\.questions from anon/);
    expect(sql).not.toMatch(/grant[^;]*public\.questions[^;]*to[^;]*anon/i);
  });

  it("どのマイグレーションでも、questions に anon / 全員向けのポリシーを作っていない", () => {
    for (const { f, text } of allSql) {
      const policies = [...text.matchAll(/create policy[\s\S]*?;/gi)].map((m) => m[0]).filter((p) => /public\.questions\b/.test(p));
      for (const p of policies) {
        expect(p, `${f}: questions のポリシーに anon / using (true) があります`).not.toMatch(/\banon\b|using\s*\(\s*true\s*\)|with check\s*\(\s*true\s*\)/i);
      }
    }
  });

  it("questions へのポリシーは SELECT(スタッフ)だけ。書き込みは RPC 経由のみ", () => {
    const policies = [...sql.matchAll(/create policy[\s\S]*?;/gi)].map((m) => m[0]).filter((p) => /public\.questions\b/.test(p));
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatch(/for select/i);
    expect(policies[0]).toMatch(/can_read_questions/);
    expect(sql).toMatch(/revoke insert, update, delete on public\.questions from authenticated/);
  });

  it("Realtime の公開対象(publication)に questions を加えていない", () => {
    for (const { f, text } of allSql) {
      expect(text, `${f}`).not.toMatch(/alter publication[^;]*public\.questions/i);
    }
  });

  it("関数は public / anon から revoke され、authenticated にだけ execute を与える", () => {
    for (const fn of ["can_read_questions(uuid)", "can_write_questions(uuid)", "save_round_questions(uuid, jsonb, boolean)"]) {
      expect(sql).toContain(`revoke all on function public.${fn} from public, anon`);
      expect(sql).toContain(`grant execute on function public.${fn} to authenticated`);
    }
    expect(sql).not.toMatch(/grant execute[^;]*to[^;]*\banon\b/i);
  });

  it("書き込みRPCは権限と所属を検証している", () => {
    const body = sql.match(/create function public\.save_round_questions[\s\S]*?\$\$;/)![0];
    expect(body).toMatch(/can_write_questions\(v_tournament\)/);
    expect(body).toMatch(/auth\.uid\(\) is null/);
    expect(body).toMatch(/does not belong to this round/);
    expect(body).toMatch(/pg_advisory_xact_lock/);
  });

  it("進行開始後は、削除・番号変更・途中挿入をDBが拒否する", () => {
    const body = sql.match(/create function public\.save_round_questions[\s\S]*?\$\$;/)![0];
    expect(body).toMatch(/v_status <> 'NOT_STARTED'/);
    expect(body).toMatch(/round already started/);
    expect(body).toMatch(/q\.number <> x\.number/);
  });

  it("番号の一意制約は並べ替えのため deferred", () => {
    expect(sql).toMatch(/unique \(round_id, number\) deferrable initially deferred/);
  });
});

describe("ROLE_ACTIONS と questions のロール判定関数の同期", () => {
  it("can_read_questions = tournament:read_questions を持つロール", () => {
    expect(rolesInHelper("can_read_questions")).toEqual(rolesAllowing("tournament:read_questions"));
  });

  it("can_write_questions = tournament:manage_questions を持つロール", () => {
    expect(rolesInHelper("can_write_questions")).toEqual(rolesAllowing("tournament:manage_questions"));
  });

  it("編集できるロールは必ず読める", () => {
    const read = new Set(rolesAllowing("tournament:read_questions"));
    for (const r of rolesAllowing("tournament:manage_questions")) expect(read.has(r)).toBe(true);
  });

  it("得点操作・配信・会場・閲覧のロールは問題文・解答を読めない", () => {
    for (const r of ["SCORE_OPERATOR", "STREAM_OPERATOR", "VENUE_STAFF", "VIEWER"] as const) {
      expect(actionsFor(r)).not.toContain("tournament:read_questions");
    }
  });
});
