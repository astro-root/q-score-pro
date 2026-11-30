import { describe, expect, it } from "vitest";
import {
  applyImport,
  canChangeStructure,
  moveQuestion,
  parseDelimited,
  parseQuestionImport,
  questionsToCsv,
  toPayload,
  validateQuestions,
  type QuestionDraft,
} from "@/lib/questions/text";

const draft = (over: Partial<QuestionDraft> = {}): QuestionDraft => ({
  id: null,
  body: "問題",
  answer: "答え",
  notes: "",
  status: "READY",
  ...over,
});

describe("parseDelimited", () => {
  it("タブ区切り(スプレッドシートからの貼り付け)", () => {
    expect(parseDelimited("a\tb\tc\nd\te\tf")).toEqual([["a", "b", "c"], ["d", "e", "f"]]);
  });

  it("カンマ区切り(CSV)。1行目にタブがなければカンマ", () => {
    expect(parseDelimited("a,b\nc,d")).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("ダブルクォートで囲まれたセルの中の改行・カンマ・\"\" を扱える", () => {
    expect(parseDelimited('"1行目\n2行目","a,b","say ""hi"""')).toEqual([["1行目\n2行目", "a,b", 'say "hi"']]);
  });

  it("CRLF と BOM を無視する", () => {
    expect(parseDelimited("\uFEFFa,b\r\nc,d\r\n")).toEqual([["a", "b"], ["c", "d"], [""]]);
  });
});

describe("parseQuestionImport", () => {
  it("見出し行(問題/解答)は読み飛ばす", () => {
    const r = parseQuestionImport("問題,解答,補足\n日本の首都は?,東京,地理");
    expect(r.rows).toEqual([{ body: "日本の首都は?", answer: "東京", notes: "地理" }]);
  });

  it("番号列つきの見出しなら、番号の列を落とす", () => {
    const r = parseQuestionImport("番号\t問題文\t解答\n1\tQ1\tA1\n2\tQ2\tA2");
    expect(r.rows.map((x) => [x.body, x.answer])).toEqual([["Q1", "A1"], ["Q2", "A2"]]);
  });

  it("見出しなしなら 問題文, 解答, 補足 の順", () => {
    const r = parseQuestionImport("Q1\tA1\tN1");
    expect(r.rows).toEqual([{ body: "Q1", answer: "A1", notes: "N1" }]);
  });

  it("空行は数えて読み飛ばす", () => {
    const r = parseQuestionImport("Q1\tA1\n\n \t \nQ2\tA2\n");
    expect(r.rows).toHaveLength(2);
    expect(r.skipped).toBeGreaterThanOrEqual(2);
  });

  it("解答が空・問題文が空の行は警告(行番号つき)だが取り込む", () => {
    const r = parseQuestionImport("Q1\tA1\nQ2\t\n\tA3");
    expect(r.rows).toHaveLength(3);
    expect(r.warnings.join("|")).toContain("2行目: 解答が空");
    expect(r.warnings.join("|")).toContain("3行目: 問題文が空");
  });

  it("長すぎる項目は警告する", () => {
    const r = parseQuestionImport(`${"あ".repeat(5001)}\tA`);
    expect(r.warnings.join("|")).toContain("5000文字");
  });
});

describe("applyImport / moveQuestion / toPayload", () => {
  it("append は末尾に新規(id なし)で足す", () => {
    const next = applyImport([draft({ id: "x" })], [{ body: "n", answer: "a", notes: "" }], "append");
    expect(next.map((q) => q.id)).toEqual(["x", null]);
  });

  it("replace は取り込んだ内容だけになる(既存の id は消える)", () => {
    const next = applyImport([draft({ id: "x" })], [{ body: "n", answer: "a", notes: "" }], "replace");
    expect(next).toHaveLength(1);
    expect(next[0].id).toBeNull();
  });

  it("並べ替えても id は保たれ、番号は並び順で振り直される", () => {
    const list = [draft({ id: "a", body: "A" }), draft({ id: "b", body: "B" }), draft({ id: "c", body: "C" })];
    const moved = moveQuestion(list, 2, -1);
    expect(moved.map((q) => q.id)).toEqual(["a", "c", "b"]);
    expect(toPayload(moved).map((p) => [p.id, p.number])).toEqual([["a", 1], ["c", 2], ["b", 3]]);
  });
});

describe("validateQuestions", () => {
  it("「使用可」で問題文が空はエラー、「準備中」なら可", () => {
    const errors = validateQuestions([draft({ body: " " }), draft({ body: "", status: "DRAFT" }), draft()]);
    expect([...errors.keys()]).toEqual([0]);
  });

  it("文字数の上限を超えるとエラー", () => {
    expect(validateQuestions([draft({ answer: "x".repeat(1001) })]).get(0)).toContain("1000");
  });
});

describe("canChangeStructure", () => {
  it("進行前のラウンドだけ、並べ替え・削除・挿入ができる", () => {
    expect(canChangeStructure("NOT_STARTED")).toBe(true);
    for (const s of ["RUNNING", "PAUSED", "FINISHED"]) expect(canChangeStructure(s)).toBe(false);
  });
});

describe("questionsToCsv", () => {
  it("番号順に出力し、状態は日本語、数式として解釈される文字は無害化される", () => {
    const csv = questionsToCsv([
      { number: 2, body: "=SUM(A1)", answer: "x", notes: null, status: "DRAFT" },
      { number: 1, body: "Q1", answer: "A1", notes: "地理", status: "READY" },
    ]);
    const lines = csv.replace(/^\uFEFF/, "").split("\r\n");
    expect(lines[0]).toBe("番号,問題文,解答,補足,状態");
    expect(lines[1]).toBe("1,Q1,A1,地理,使用可");
    expect(lines[2]).toContain("'=SUM(A1)");
    expect(lines[2]).toContain("準備中");
  });
});
