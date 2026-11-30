import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getTournamentRole } from "@/lib/auth/current-user";
import { can } from "@/lib/permissions";
import { questionsToCsv } from "@/lib/questions/text";

type RouteParams = { params: Promise<{ tournamentId: string; roundId: string }> };

// GET /api/tournaments/[tournamentId]/rounds/[roundId]/questions/export
// 問題の一覧(解答つき)を CSV で出力する。解答を含むため、編集権限(manage_questions)を持つ人だけ。
export async function GET(_request: Request, { params }: RouteParams) {
  const { tournamentId, roundId } = await params;
  const role = await getTournamentRole(tournamentId);
  if (!can(role, "tournament:manage_questions")) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const supabase = await createClient();
  const { data: round } = await supabase
    .from("rounds")
    .select("id")
    .eq("id", roundId)
    .eq("tournament_id", tournamentId)
    .maybeSingle();
  if (!round) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const PAGE = 1000;
  const all: { number: number; body: string; answer: string; notes: string | null; status: "DRAFT" | "READY" }[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("questions")
      .select("number, body, answer, notes, status")
      .eq("round_id", roundId)
      .order("number", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    all.push(...(data ?? []));
    if ((data ?? []).length < PAGE) break;
  }

  return new NextResponse(questionsToCsv(all), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="questions-${roundId}.csv"`,
      // 解答を含むので、どこにもキャッシュさせない
      "Cache-Control": "no-store",
    },
  });
}
