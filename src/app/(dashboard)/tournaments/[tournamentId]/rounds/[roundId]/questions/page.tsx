import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getTournamentRole } from "@/lib/auth/current-user";
import { can } from "@/lib/permissions";
import { canChangeStructure, type QuestionDraft } from "@/lib/questions/text";
import { Badge } from "@/components/ui/Badge";
import { LinkButton } from "@/components/ui/Button";
import { PageHeader } from "@/components/ui/PageHeader";
import { QuestionsEditor } from "./questions-editor";

export default async function RoundQuestionsPage({
  params,
}: {
  params: Promise<{ tournamentId: string; roundId: string }>;
}) {
  const { tournamentId, roundId } = await params;
  const role = await getTournamentRole(tournamentId);
  if (!role) notFound();
  // 問題文・解答を見られるのは read_questions を持つ役割だけ(得点操作・配信・閲覧などには見せない)
  if (!can(role, "tournament:read_questions")) redirect(`/tournaments/${tournamentId}/rounds/${roundId}`);

  const supabase = await createClient();
  const { data: round } = await supabase
    .from("rounds")
    .select("id, name, status, current_question_number")
    .eq("id", roundId)
    .eq("tournament_id", tournamentId)
    .maybeSingle();
  if (!round) notFound();

  const { data: rows, error } = await supabase
    .from("questions")
    .select("id, number, body, answer, notes, status")
    .eq("round_id", roundId)
    .order("number", { ascending: true })
    .limit(2000);

  if (error) {
    return (
      <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
        問題を取得できませんでした: {error.message}
        <br />
        マイグレーション 0017 が適用されているか確認してください。
      </p>
    );
  }

  const initial: QuestionDraft[] = (rows ?? []).map((q) => ({
    id: q.id,
    body: q.body,
    answer: q.answer,
    notes: q.notes ?? "",
    status: q.status,
  }));
  const canManage = can(role, "tournament:manage_questions");

  return (
    <div>
      <PageHeader
        eyebrow="問題管理"
        title={round.name}
        description="問題文・解答は未公開情報です。公開ページ・OBS・参加者には表示されません。"
        actions={
          <>
            {canManage && initial.length > 0 && (
              <a
                href={`/api/tournaments/${tournamentId}/rounds/${roundId}/questions/export`}
                className="inline-flex items-center rounded-xl border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink transition hover:border-border-strong hover:bg-surface-muted"
              >
                CSV出力
              </a>
            )}
            <LinkButton href={`/tournaments/${tournamentId}/rounds/${roundId}`} variant="secondary" size="sm">
              ラウンド詳細へ
            </LinkButton>
          </>
        }
      />
      {!canChangeStructure(round.status) && (
        <p className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning-soft px-3 py-2 text-sm text-warning">
          <Badge tone="warning">進行中</Badge>
          このラウンドは進行が始まっているため、問題の並べ替え・削除・途中への挿入はできません(得点の記録と問題番号がずれるため)。文面の修正と、末尾への追加はできます。
        </p>
      )}
      <QuestionsEditor
        tournamentId={tournamentId}
        roundId={roundId}
        initial={initial}
        canManage={canManage}
        structureLocked={!canChangeStructure(round.status)}
        currentQuestionNumber={round.current_question_number}
      />
    </div>
  );
}
