#!/usr/bin/env bash
# Phase 4a (問題管理) を、ブランチ作成 → DB適用 → 型再生成 → 検証 → main へマージ & push まで進める。
# 途中で失敗しても、同じコマンドをもう一度実行すれば続きから再開できる
# (ブランチ上で再実行すると、適用済みのDBマイグレーションは自動でスキップする)。
# 使い方: ダウンロードした phase4a.patch と、このファイルを同じ場所に置いて  bash ship-phase4a.sh
set -euo pipefail

REPO="${QSP_REPO:-$HOME/q-score-pro}"
BRANCH=feature/phase4a-questions
MIG=0017_questions.sql
HERE="$(cd "$(dirname "$0")" && pwd)"

PATCH=""
for c in "$HERE/phase4a.patch" "$HOME/qsp-patches/phase4a.patch" "$HOME/Downloads/phase4a.patch" "$REPO/phase4a.patch"; do
  [ -f "$c" ] && { PATCH="$c"; break; }
done
[ -n "$PATCH" ] || { echo "ERROR: phase4a.patch が見つかりません。このスクリプトと同じフォルダに置いてください" >&2; exit 1; }
mkdir -p "$HOME/qsp-patches"
case "$PATCH" in "$REPO"/*) mv "$PATCH" "$HOME/qsp-patches/phase4a.patch"; PATCH="$HOME/qsp-patches/phase4a.patch" ;; esac
echo "パッチ: $PATCH"

cd "$REPO"
[ -f package.json ] && [ -d src/app ] || { echo "ERROR: $REPO がリポジトリではありません" >&2; exit 1; }

CUR="$(git branch --show-current)"
if [ "$CUR" = "main" ]; then
  echo "== 新規開始 =="
  git diff --quiet && git diff --cached --quiet || { echo "ERROR: 未コミットの変更があります" >&2; exit 1; }
  git fetch origin
  git merge-base --is-ancestor origin/main main || { echo "ERROR: main が origin/main から分岐しています" >&2; exit 1; }
  [ "$(git rev-parse main)" = "$(git rev-parse origin/main)" ] || { echo "ERROR: main に未pushのコミットがあります。先に push してください" >&2; exit 1; }
  [ -f supabase/migrations/0016_public_page_results.sql ] || { echo "ERROR: Phase 3b (0016) が main にありません" >&2; exit 1; }
  git switch -c "$BRANCH"
  echo "== 衝突チェック(失敗してもファイルは変更されません) =="
  patch --batch -p1 --dry-run < "$PATCH" >/dev/null
  patch --batch -p1 < "$PATCH"
  find . -name '*.orig' -not -path './node_modules/*' -delete
elif [ "$CUR" = "$BRANCH" ]; then
  echo "== 再開: $BRANCH の続きから進めます =="
  [ -f "supabase/migrations/$MIG" ] || { echo "ERROR: $MIG がありません(パッチが適用されていません)" >&2; exit 1; }
else
  echo "ERROR: main でも $BRANCH でもありません (現在: $CUR)" >&2; exit 1
fi

# 作業ツリーの変更が「パッチの内容 + 再生成した型」の範囲内であることを確認(予期しないファイルをコミットしない)
EXPECTED="$(grep '^+++ b/' "$PATCH" | sed 's#^+++ b/##; s#\t.*##' | sort -u)"
ALLOWED="$( { echo "$EXPECTED"; echo src/types/database.generated.ts; } | sort -u)"
ACTUAL="$(git status --porcelain -uall | cut -c4- | sort -u)"
STRAY="$(comm -13 <(echo "$ALLOWED") <(echo "$ACTUAL") || true)"
if [ -n "$STRAY" ]; then
  echo "ERROR: パッチの対象外のファイルが変更されています:" >&2; echo "$STRAY" >&2; exit 1
fi

echo "== 1/5 Supabase のログイン確認 =="
npx --yes supabase projects list >/dev/null 2>&1 \
  || { echo "ERROR: Supabase にログインしていません。先に  npx supabase login  を実行してください" >&2; exit 1; }

echo "== 2/5 DB dry-run(本番には変更を加えません) =="
OUT="$(npx --yes supabase db push --remote --dry-run 2>&1)" || { echo "$OUT"; echo "ERROR: dry-run に失敗" >&2; exit 1; }
echo "$OUT"
PENDING="$(printf '%s\n' "$OUT" | grep -oE '[0-9]{4}_[A-Za-z0-9_]+\.sql' | sort -u | tr '\n' ' ' || true)"
if [ -z "$PENDING" ]; then
  echo "適用待ちのマイグレーションはありません($MIG は適用済み)。DB の適用をスキップします"
elif [ "$PENDING" = "$MIG " ]; then
  echo "== 本番DBへ適用(確認プロンプトが出たら y) =="
  echo "   ※ questions テーブルを新設します。匿名(anon)からは読めません。既存データには触れません"
  npx --yes supabase db push --remote
else
  echo "ERROR: 適用予定が $MIG だけではありません: [${PENDING}]。何も適用していません" >&2; exit 1
fi

echo "== 3/5 型を実スキーマから再生成して検証 =="
bash scripts/gen-types.sh
npx tsc --noEmit
npm run lint
npm test
npm run build

echo "== 4/5 コミット =="
echo "$ALLOWED" | xargs -d '\n' git add --
LEFT="$(git status --porcelain -uall | grep -v '^[AM] ' || true)"
[ -z "$LEFT" ] || { echo "ERROR: コミット対象外の変更が残っています:" >&2; echo "$LEFT" >&2; exit 1; }
if ! git diff --cached --quiet; then
  git commit -m "feat(questions): per-round question management with staff-only access

- migration 0017: questions table (RLS select for OWNER/ADMIN/QUESTION_MANAGER/GRADER only,
  no anon access, writes only via save_round_questions RPC), deferred unique number for reordering
  in-DB lock: after a round starts, no delete / renumber / mid insertion (score history stays valid)
- permissions: tournament:read_questions (GRADER can read answers, not edit)
- API: PUT questions (409 confirm on delete, 409 when structure locked), CSV export (manage_questions only)
- UI: questions editor with paste/CSV import preview, reorder, filter, Ctrl+S, read-only for graders
- tests: import parser, structure lock, and migration-level checks that questions are never exposed to anon"
fi

echo "== 5/5 main にマージして push =="
git switch main
git merge --no-ff "$BRANCH" -m "Merge $BRANCH"
git push origin main
echo "完了: Phase 4a を main に反映しました"
