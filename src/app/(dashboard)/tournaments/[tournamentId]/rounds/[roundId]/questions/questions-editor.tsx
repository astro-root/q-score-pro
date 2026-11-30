"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { requestJson } from "@/lib/api/request";
import {
  applyImport,
  moveQuestion,
  parseQuestionImport,
  toPayload,
  validateQuestions,
  LIMITS,
  type ImportResult,
  type QuestionDraft,
} from "@/lib/questions/text";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FormMessage } from "@/components/ui/Field";

const inputClass =
  "w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-sm text-ink focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary disabled:bg-surface-muted disabled:text-body";

const snapshot = (list: QuestionDraft[]) => JSON.stringify(list);

export function QuestionsEditor({
  tournamentId,
  roundId,
  initial,
  canManage,
  structureLocked,
  currentQuestionNumber,
}: {
  tournamentId: string;
  roundId: string;
  initial: QuestionDraft[];
  canManage: boolean;
  structureLocked: boolean;
  currentQuestionNumber: number;
}) {
  const router = useRouter();
  const [list, setList] = useState<QuestionDraft[]>(initial);
  const [savedSnapshot, setSavedSnapshot] = useState(() => snapshot(initial));
  const [syncedFrom, setSyncedFrom] = useState(initial);
  const [awaitingRefresh, setAwaitingRefresh] = useState(false);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMode, setImportMode] = useState<"append" | "replace">("append");
  const [preview, setPreview] = useState<ImportResult | null>(null);

  const dirty = snapshot(list) !== savedSnapshot;

  // 保存後の router.refresh() で新しい initial(サーバーが採番した id つき)が届いたら、それに合わせる。
  // useEffect で setState するとレンダーが連鎖するため、描画中に調整する公式パターンを使う。
  if (initial !== syncedFrom && (awaitingRefresh || !dirty)) {
    setSyncedFrom(initial);
    setList(initial);
    setSavedSnapshot(snapshot(initial));
    setAwaitingRefresh(false);
  }

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const errors = useMemo(() => validateQuestions(list), [list]);
  const editable = canManage;

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return list
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !q || `${item.body} ${item.answer} ${item.notes}`.toLowerCase().includes(q));
  }, [list, filter]);

  const update = (index: number, patch: Partial<QuestionDraft>) =>
    setList((prev) => prev.map((q, i) => (i === index ? { ...q, ...patch } : q)));

  /** 進行中は、保存済みの問題の移動・削除と、途中への挿入ができない(新規に足した行だけ自由) */
  const rowLocked = (q: QuestionDraft) => structureLocked && q.id !== null;

  function addAtEnd() {
    setList((prev) => [...prev, { id: null, body: "", answer: "", notes: "", status: "DRAFT" }]);
  }

  function insertBelow(index: number) {
    setList((prev) => [...prev.slice(0, index + 1), { id: null, body: "", answer: "", notes: "", status: "DRAFT" }, ...prev.slice(index + 1)]);
  }

  function remove(index: number) {
    const q = list[index];
    if (q.id !== null && !window.confirm(`第${index + 1}問を削除します。後ろの問題の番号が1つずつ繰り上がります。よろしいですか?`)) return;
    setList((prev) => prev.filter((_, i) => i !== index));
  }

  function runPreview() {
    setPreview(parseQuestionImport(importText));
  }

  function applyPreview() {
    if (!preview || preview.rows.length === 0) return;
    setList((prev) => applyImport(prev, preview.rows, structureLocked ? "append" : importMode));
    setMessage({ tone: "success", text: `${preview.rows.length}問を取り込みました。内容を確認して「保存」を押してください` });
    setImportText("");
    setPreview(null);
    setImportOpen(false);
  }

  function onFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setImportText(text);
      setPreview(parseQuestionImport(text));
    };
    reader.readAsText(file, "utf-8");
  }

  async function save(allowDelete = false) {
    if (!editable || busy) return;
    setShowErrors(true);
    if (errors.size > 0) {
      setMessage({ tone: "error", text: `${errors.size}件の入力に問題があります。赤字の問題を確認してください` });
      return;
    }
    setBusy(true);
    setMessage(null);
    const res = await requestJson<{ count: number }>(`/api/tournaments/${tournamentId}/rounds/${roundId}/questions`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questions: toPayload(list), allowDelete }),
    });
    setBusy(false);
    if (!res.ok) {
      if (res.status === 409 && !allowDelete && res.message.includes("削除します")) {
        if (window.confirm(`${res.message}\n解答や補足も含めて消えます。`)) await save(true);
        return;
      }
      setMessage({ tone: "error", text: `保存できませんでした: ${res.message}(入力は残っています)` });
      return;
    }
    setAwaitingRefresh(true);
    setShowErrors(false);
    setMessage({ tone: "success", text: `${res.data.count}問を保存しました` });
    router.refresh();
  }

  return (
    <div
      className="flex flex-col gap-4"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void save();
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="問題文・解答で絞り込み"
            aria-label="問題を絞り込み"
            className="w-64 rounded-xl border border-border-strong bg-surface px-3 py-2 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          />
          <span className="text-xs text-muted">
            {list.length}問(使用可 {list.filter((q) => q.status === "READY").length} / 準備中 {list.filter((q) => q.status === "DRAFT").length})
          </span>
        </div>
        {editable && (
          <div className="flex items-center gap-2">
            {dirty && <Badge tone="warning">未保存の変更</Badge>}
            <Button variant="secondary" size="sm" onClick={() => setImportOpen((v) => !v)}>
              一括取り込み
            </Button>
            <Button onClick={() => save()} disabled={busy || !dirty}>
              {busy ? "保存中..." : "保存 (Ctrl+S)"}
            </Button>
          </div>
        )}
      </div>

      {!editable && (
        <p className="rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm text-muted">
          閲覧のみです。問題の編集には、問題管理者以上の役割が必要です。
        </p>
      )}
      {message && <FormMessage tone={message.tone}>{message.text}</FormMessage>}

      {importOpen && editable && (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4">
          <p className="text-sm text-body">
            スプレッドシートからコピーして貼り付けるか、CSV / TSV ファイルを選びます。列は
            <strong className="text-ink"> 問題文 / 解答 / 補足(任意)</strong>
            の順です(1行目に「問題・解答」の見出しがあれば自動で読み飛ばします)。
          </p>
          <textarea
            value={importText}
            onChange={(e) => {
              setImportText(e.target.value);
              setPreview(null);
            }}
            rows={6}
            placeholder={"日本の首都は?\t東京\t地理\n光の速さは秒速約何万km?\t30万km"}
            aria-label="取り込むテキスト"
            className={`${inputClass} font-mono`}
          />
          <div className="flex flex-wrap items-center gap-3">
            <input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" onChange={(e) => onFile(e.target.files?.[0])} className="text-xs" />
            <label className="flex items-center gap-1 text-sm text-body">
              <input type="radio" checked={importMode === "append" || structureLocked} onChange={() => setImportMode("append")} />
              末尾に追加
            </label>
            <label className={`flex items-center gap-1 text-sm ${structureLocked ? "text-muted" : "text-body"}`}>
              <input type="radio" disabled={structureLocked} checked={importMode === "replace" && !structureLocked} onChange={() => setImportMode("replace")} />
              全て置き換える(既存の問題は削除されます)
            </label>
            <Button variant="secondary" size="sm" onClick={runPreview} disabled={importText.trim() === ""}>
              プレビュー
            </Button>
          </div>
          {preview && (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-muted p-3 text-sm">
              <p className="text-ink">
                <strong>{preview.rows.length}問</strong>を取り込めます
                {preview.skipped > 0 && <span className="text-muted">(空行 {preview.skipped}行は読み飛ばし)</span>}
              </p>
              {preview.warnings.length > 0 && (
                <ul className="max-h-32 list-disc overflow-auto pl-5 text-xs text-warning">
                  {preview.warnings.slice(0, 50).map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                  {preview.warnings.length > 50 && <li>ほか {preview.warnings.length - 50}件</li>}
                </ul>
              )}
              <div>
                <Button size="sm" onClick={applyPreview} disabled={preview.rows.length === 0}>
                  この内容を取り込む(まだ保存はされません)
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <ol className="flex flex-col gap-3">
        {list.length === 0 && (
          <li className="rounded-xl border border-dashed border-border-strong bg-surface px-4 py-8 text-center text-sm text-muted">
            まだ問題がありません。{editable ? "「一括取り込み」か下の「+ 問題を追加」から登録できます。" : ""}
          </li>
        )}
        {visible.map(({ item: q, index }) => {
          const err = showErrors ? errors.get(index) : undefined;
          const locked = rowLocked(q);
          const isCurrent = index + 1 === currentQuestionNumber;
          return (
            <li key={q.id ?? `new-${index}`} className={`rounded-xl border bg-surface p-3 sm:p-4 ${err ? "border-danger" : isCurrent ? "border-primary" : "border-border"}`}>
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex w-14 shrink-0 flex-col items-center gap-1">
                  <span className="font-score text-lg font-bold text-ink">{index + 1}</span>
                  {isCurrent && <Badge tone="primary">現在</Badge>}
                  <Badge tone={q.status === "READY" ? "success" : "neutral"}>{q.status === "READY" ? "使用可" : "準備中"}</Badge>
                </div>

                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-6">
                  <textarea
                    value={q.body}
                    onChange={(e) => update(index, { body: e.target.value })}
                    disabled={!editable}
                    rows={2}
                    maxLength={LIMITS.body}
                    placeholder="問題文"
                    aria-label={`第${index + 1}問の問題文`}
                    className={`${inputClass} sm:col-span-6`}
                  />
                  <input
                    value={q.answer}
                    onChange={(e) => update(index, { answer: e.target.value })}
                    disabled={!editable}
                    maxLength={LIMITS.answer}
                    placeholder="解答"
                    aria-label={`第${index + 1}問の解答`}
                    className={`${inputClass} sm:col-span-3`}
                  />
                  <input
                    value={q.notes}
                    onChange={(e) => update(index, { notes: e.target.value })}
                    disabled={!editable}
                    maxLength={LIMITS.notes}
                    placeholder="補足(別解・読みの注意など)"
                    aria-label={`第${index + 1}問の補足`}
                    className={`${inputClass} sm:col-span-2`}
                  />
                  <select
                    value={q.status}
                    onChange={(e) => update(index, { status: e.target.value as QuestionDraft["status"] })}
                    disabled={!editable}
                    aria-label={`第${index + 1}問の状態`}
                    className={inputClass}
                  >
                    <option value="READY">使用可</option>
                    <option value="DRAFT">準備中</option>
                  </select>
                  {err && (
                    <p role="alert" className="text-xs font-medium text-danger sm:col-span-6">
                      {err}
                    </p>
                  )}
                </div>

                {editable && (
                  <div className="flex shrink-0 flex-col gap-1">
                    <div className="flex gap-1">
                      <button
                        type="button"
                        disabled={locked || index === 0 || (structureLocked && list[index - 1]?.id !== null)}
                        onClick={() => setList((p) => moveQuestion(p, index, -1))}
                        aria-label="上へ移動"
                        className="rounded border border-border px-2 py-0.5 text-xs text-body hover:bg-surface-muted disabled:opacity-30"
                      >
                        ▲
                      </button>
                      <button
                        type="button"
                        disabled={locked || index === list.length - 1}
                        onClick={() => setList((p) => moveQuestion(p, index, 1))}
                        aria-label="下へ移動"
                        className="rounded border border-border px-2 py-0.5 text-xs text-body hover:bg-surface-muted disabled:opacity-30"
                      >
                        ▼
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={structureLocked && index !== list.length - 1}
                      onClick={() => insertBelow(index)}
                      className="rounded border border-border px-2 py-0.5 text-xs text-body hover:bg-surface-muted disabled:opacity-30"
                    >
                      下に挿入
                    </button>
                    <Button variant="danger" size="sm" disabled={locked} onClick={() => remove(index)}>
                      削除
                    </Button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {filter && visible.length === 0 && <p className="text-center text-sm text-muted">該当する問題がありません</p>}

      {editable && (
        <div>
          <Button variant="secondary" onClick={addAtEnd}>
            + 問題を追加
          </Button>
        </div>
      )}
    </div>
  );
}
