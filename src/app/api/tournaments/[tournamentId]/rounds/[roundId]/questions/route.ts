import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getTournamentRole } from "@/lib/auth/current-user";
import { can } from "@/lib/permissions";
import { mapRpcError } from "@/lib/supabase/rpc-errors";
import { LIMITS, MAX_QUESTIONS } from "@/lib/questions/text";

const bodySchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().uuid().nullable(),
        number: z.number().int().min(1).max(100000),
        body: z.string().max(LIMITS.body),
        answer: z.string().max(LIMITS.answer),
        notes: z.string().max(LIMITS.notes),
        status: z.enum(["DRAFT", "READY"]),
      })
    )
    .max(MAX_QUESTIONS),
  // 送られなかった既存の問題を削除してよいか。既定は false(削除せず 409 で確認を求める)。
  allowDelete: z.boolean().optional(),
});

type RouteParams = { params: Promise<{ tournamentId: string; roundId: string }> };

// PUT /api/tournaments/[tournamentId]/rounds/[roundId]/questions
// ラウンドの問題一覧を、送られた内容にまとめて揃える(DBの save_round_questions が1トランザクションで処理)。
// 権限・他大会の混入・進行開始後の番号ロックは DB 側でも検証される。
export async function PUT(request: Request, { params }: RouteParams) {
  const { tournamentId, roundId } = await params;
  const role = await getTournamentRole(tournamentId);
  if (!can(role, "tournament:manage_questions")) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", message: "入力内容を確認してください", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const supabase = await createClient();
  // 別大会のラウンドを指定されても RPC に渡さない
  const { data: round, error: roundError } = await supabase
    .from("rounds")
    .select("id")
    .eq("id", roundId)
    .eq("tournament_id", tournamentId)
    .maybeSingle();
  if (roundError) return NextResponse.json({ error: roundError.message }, { status: 500 });
  if (!round) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { data, error } = await supabase.rpc("save_round_questions", {
    p_round_id: roundId,
    p_questions: parsed.data.questions,
    p_allow_delete: parsed.data.allowDelete ?? false,
  });

  if (error) {
    if (error.code === "22023" && error.message.includes("round already started")) {
      return NextResponse.json(
        {
          error: "structure_locked",
          message:
            "進行が始まったラウンドでは、問題の並べ替え・削除・途中への挿入はできません(文面の修正と、末尾への追加のみ可能です)",
        },
        { status: 409 }
      );
    }
    const mapped = mapRpcError(error);
    return NextResponse.json(mapped.body, { status: mapped.status });
  }

  const result = data as { applied: boolean; would_delete?: number[]; count?: number };
  if (!result.applied) {
    const numbers = result.would_delete ?? [];
    return NextResponse.json(
      {
        error: "would_delete_questions",
        message: `問題 ${numbers.join(", ")} を削除します(${numbers.length}問)。よろしいですか?`,
        numbers,
      },
      { status: 409 }
    );
  }
  return NextResponse.json({ count: result.count ?? 0 });
}
