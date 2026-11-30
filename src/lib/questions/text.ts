/**
 * 問題一覧の編集・取り込み・出力(純粋関数)。
 *
 * 問題番号は「並び順そのもの」(1..N)。画面では番号を直接編集させず、並べ替えると
 * 番号が振り直される。保存時に toPayload() で index + 1 を番号にする。
 */
import { buildCsv } from "@/lib/csv";
import { moveItem } from "@/lib/entries/fields";

export type QuestionStatus = "DRAFT" | "READY";

export interface QuestionDraft {
  /** 保存済みの問題の id。新規は null */
  id: string | null;
  body: string;
  answer: string;
  notes: string;
  status: QuestionStatus;
}

export interface ImportRow {
  body: string;
  answer: string;
  notes: string;
}

export const MAX_QUESTIONS = 2000;
export const LIMITS = { body: 5000, answer: 1000, notes: 2000 } as const;

/**
 * 区切り文字つきテキスト(スプレッドシートからの貼り付け = タブ、CSV = カンマ)を
 * 行×セルに分ける。ダブルクォートで囲まれたセル内の改行・区切り文字・"" に対応。
 */
export function parseDelimited(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = text.split("\n").find((l) => l.trim() !== "") ?? "";
  const delimiter = firstLine.includes("\t") ? "\t" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += c;
      }
    } else if (c === '"' && cell === "") {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += c;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

const HEADER_WORDS = {
  number: ["番号", "no", "no.", "#", "問題番号"],
  body: ["問題", "問題文", "question"],
  answer: ["解答", "答え", "answer"],
  notes: ["補足", "備考", "notes", "note", "ジャンル"],
};

function matches(cell: string | undefined, words: string[]): boolean {
  const v = (cell ?? "").trim().toLowerCase();
  return words.some((w) => v === w);
}

export interface ImportResult {
  rows: ImportRow[];
  /** 取り込まなかった行数(空行) */
  skipped: number;
  warnings: string[];
}

/**
 * 貼り付け・CSV を問題の行に変換する。
 * 列順: [番号(任意)] 問題文, 解答, 補足(任意)。1行目が見出し(問題/解答 など)なら読み飛ばす。
 */
export function parseQuestionImport(text: string): ImportResult {
  const all = parseDelimited(text);
  const warnings: string[] = [];
  let skipped = 0;
  let rows = all;

  // 見出し行の検出(番号列があるかも含めて判定)
  let hasNumberColumn = false;
  const head = rows[0];
  if (head) {
    const offset = matches(head[0], HEADER_WORDS.number) ? 1 : 0;
    if (matches(head[offset], HEADER_WORDS.body) && matches(head[offset + 1], HEADER_WORDS.answer)) {
      hasNumberColumn = offset === 1;
      rows = rows.slice(1);
    }
  }

  const result: ImportRow[] = [];
  rows.forEach((cells, index) => {
    if (cells.every((c) => c.trim() === "")) {
      skipped++;
      return;
    }
    const offset = hasNumberColumn ? 1 : 0;
    const row: ImportRow = {
      body: (cells[offset] ?? "").trim(),
      answer: (cells[offset + 1] ?? "").trim(),
      notes: (cells[offset + 2] ?? "").trim(),
    };
    const line = index + 1 + (all.length - rows.length);
    if (row.body === "") warnings.push(`${line}行目: 問題文が空です`);
    else if (row.answer === "") warnings.push(`${line}行目: 解答が空です`);
    if (row.body.length > LIMITS.body) warnings.push(`${line}行目: 問題文が${LIMITS.body}文字を超えています(超過分は保存できません)`);
    if (row.answer.length > LIMITS.answer) warnings.push(`${line}行目: 解答が${LIMITS.answer}文字を超えています`);
    if (row.notes.length > LIMITS.notes) warnings.push(`${line}行目: 補足が${LIMITS.notes}文字を超えています`);
    result.push(row);
  });

  if (result.length > MAX_QUESTIONS) {
    warnings.push(`1ラウンドの問題数は最大${MAX_QUESTIONS}問です(${result.length}問ありました)`);
  }
  return { rows: result, skipped, warnings };
}

export function applyImport(
  existing: readonly QuestionDraft[],
  imported: readonly ImportRow[],
  mode: "append" | "replace"
): QuestionDraft[] {
  const added: QuestionDraft[] = imported.map((r) => ({
    id: null,
    body: r.body,
    answer: r.answer,
    notes: r.notes,
    status: "READY",
  }));
  return mode === "append" ? [...existing, ...added] : added;
}

export function moveQuestion(list: readonly QuestionDraft[], index: number, direction: -1 | 1): QuestionDraft[] {
  return moveItem(list, index, direction);
}

/** 保存用の形。番号は並び順(index + 1)。 */
export function toPayload(list: readonly QuestionDraft[]) {
  return list.map((q, index) => ({
    id: q.id,
    number: index + 1,
    body: q.body,
    answer: q.answer,
    notes: q.notes,
    status: q.status,
  }));
}

/** 内容の検証(保存前)。問題番号 index -> メッセージ。 */
export function validateQuestions(list: readonly QuestionDraft[]): Map<number, string> {
  const errors = new Map<number, string>();
  if (list.length > MAX_QUESTIONS) errors.set(0, `問題数が上限(${MAX_QUESTIONS}問)を超えています`);
  list.forEach((q, i) => {
    if (q.status === "READY" && q.body.trim() === "") errors.set(i, "「使用可」の問題には問題文が必要です(空のままなら「準備中」にしてください)");
    else if (q.body.length > LIMITS.body) errors.set(i, `問題文は${LIMITS.body}文字までです`);
    else if (q.answer.length > LIMITS.answer) errors.set(i, `解答は${LIMITS.answer}文字までです`);
    else if (q.notes.length > LIMITS.notes) errors.set(i, `補足は${LIMITS.notes}文字までです`);
  });
  return errors;
}

/**
 * 進行が始まったラウンドでは、番号の振り直しになる操作(並べ替え・途中への挿入・削除)を禁止する。
 * 得点の記録(score_events.question_number)は番号で問題を指しているため、後から番号が
 * ずれると「どの問題で正解したか」の履歴が食い違う。文面の修正と末尾への追加は安全。
 */
export function canChangeStructure(roundStatus: string): boolean {
  return roundStatus === "NOT_STARTED";
}

export function questionsCsvRows(
  list: readonly { number: number; body: string; answer: string; notes: string | null; status: QuestionStatus }[]
): unknown[][] {
  return [
    ["番号", "問題文", "解答", "補足", "状態"],
    ...[...list]
      .sort((a, b) => a.number - b.number)
      .map((q) => [q.number, q.body, q.answer, q.notes ?? "", q.status === "READY" ? "使用可" : "準備中"]),
  ];
}

/** CSV 文字列(数式インジェクション対策済み)。 */
export function questionsToCsv(list: Parameters<typeof questionsCsvRows>[0]): string {
  return buildCsv(questionsCsvRows(list));
}
