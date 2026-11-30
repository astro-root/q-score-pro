-- =============================================================================
-- Q-Score Pro : 0017
-- 問題管理 (questions)
--
-- モデル: 問題は「ラウンド」に属する。ラウンド = 実際に問題を読み、得点を付ける進行の
--   最小単位(= 仕様でいう Set / Group)。組ごとに独立して進める場合は組ごとにラウンドを作る。
--   問題番号は 1..N の並び順そのもの(rounds.current_question_number が指す番号)。
--
-- セキュリティ(最重要): 問題文・解答は未公開情報。
--   * 匿名(anon)向けのポリシー・権限は一切作らない。OBS / 公開ページは questions を読めない。
--     表示画面に問題文を出すときは、スタッフが「表示した」時点のスナップショットだけを
--     別の公開用テーブルに書く設計にする(Phase 6)。questions 自体は決して公開しない。
--   * 読み取り: OWNER / ADMIN / QUESTION_MANAGER / GRADER (tournament:read_questions)
--   * 書き込み: OWNER / ADMIN / QUESTION_MANAGER (tournament:manage_questions)
--     書き込みは SECURITY DEFINER の RPC (save_round_questions) だけ。直接の
--     INSERT / UPDATE / DELETE ポリシーは作らない(検証をすり抜けられないようにする)。
--   * ロール配列を変えたら src/lib/permissions/index.ts の ROLE_ACTIONS も同時に直す
--     (tests/unit/questions-security.test.ts が同期を検証する)。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. ロール判定ヘルパー
-- ---------------------------------------------------------------------------

-- tournament:read_questions = OWNER / ADMIN / QUESTION_MANAGER / GRADER
create function public.can_read_questions(p_tournament_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select public.has_tournament_role(
    p_tournament_id,
    array['OWNER', 'ADMIN', 'QUESTION_MANAGER', 'GRADER']::public.tournament_member_role[]
  );
$$;

-- tournament:manage_questions = OWNER / ADMIN / QUESTION_MANAGER
create function public.can_write_questions(p_tournament_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select public.has_tournament_role(
    p_tournament_id,
    array['OWNER', 'ADMIN', 'QUESTION_MANAGER']::public.tournament_member_role[]
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. テーブル
-- ---------------------------------------------------------------------------
-- DRAFT = 準備中(本番では使わない) / READY = 本番で使える
create type public.question_status as enum ('DRAFT', 'READY');

create table public.questions (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  round_id uuid not null references public.rounds (id) on delete cascade,
  number integer not null check (number > 0),
  body text not null default '' check (char_length(body) <= 5000),
  answer text not null default '' check (char_length(answer) <= 1000),
  notes text check (notes is null or char_length(notes) <= 2000),
  status public.question_status not null default 'READY',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- 並べ替え(番号の入れ替え)を1回の保存で行えるよう、判定はトランザクション終了時にする。
  constraint questions_round_number_key unique (round_id, number) deferrable initially deferred
);

comment on table public.questions is
  'ラウンドの問題。未公開情報。anon には一切公開しない(ポリシーなし)。書き込みは save_round_questions RPC のみ。';
comment on column public.questions.notes is '補足(ジャンル・別解・読み上げの注意など)。スタッフ専用。';

create index questions_tournament_id_idx on public.questions (tournament_id);

create trigger set_questions_updated_at
  before update on public.questions
  for each row execute procedure public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. RLS: スタッフの読み取りのみ
-- ---------------------------------------------------------------------------
alter table public.questions enable row level security;

revoke all on public.questions from anon;
revoke insert, update, delete on public.questions from authenticated;

create policy "questions_select_staff"
  on public.questions for select
  using (public.can_read_questions(tournament_id));

-- ---------------------------------------------------------------------------
-- 4. 保存 RPC: ラウンドの問題一覧を、送られた内容にまとめて揃える(1トランザクション)
--    p_questions: [{ id: uuid|null, number, body, answer, notes, status }]
--      id あり = 既存の更新(番号の入れ替えも可) / id なし = 追加。
--      送られなかった既存の問題は削除対象。p_allow_delete = false のときは何も変更せず
--      { applied: false, would_delete: [番号...] } を返す(呼び出し側が確認を取る)。
--      進行開始後(rounds.status <> NOT_STARTED)は、削除・番号の変更・途中への挿入を拒否する。
-- ---------------------------------------------------------------------------
create function public.save_round_questions(
  p_round_id uuid,
  p_questions jsonb,
  p_allow_delete boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tournament uuid;
  v_status public.round_status;
  v_deleted integer[];
  v_count integer;
begin
  select r.tournament_id, r.status into v_tournament, v_status from public.rounds r where r.id = p_round_id;
  if v_tournament is null then
    raise exception 'round not found' using errcode = 'P0002';
  end if;
  if auth.uid() is null or not public.can_write_questions(v_tournament) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if jsonb_typeof(p_questions) is distinct from 'array' or jsonb_array_length(p_questions) > 2000 then
    raise exception 'p_questions must be a json array (max 2000)' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_round_id::text, 17));

  -- 入力の検証(番号・重複・長さ・状態・id の所属)
  if exists (
    select 1
    from jsonb_to_recordset(p_questions) as x(id uuid, number integer, body text, answer text, notes text, status text)
    where x.number is null or x.number <= 0
       or char_length(coalesce(x.body, '')) > 5000
       or char_length(coalesce(x.answer, '')) > 1000
       or char_length(coalesce(x.notes, '')) > 2000
       or coalesce(x.status, 'READY') not in ('DRAFT', 'READY')
  ) then
    raise exception 'invalid question value' using errcode = '22023';
  end if;
  if (select count(*) <> count(distinct x.number)
      from jsonb_to_recordset(p_questions) as x(number integer)) then
    raise exception 'duplicate question number' using errcode = '22023';
  end if;
  if (select count(x.id) <> count(distinct x.id)
      from jsonb_to_recordset(p_questions) as x(id uuid)) then
    raise exception 'duplicate question id' using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_to_recordset(p_questions) as x(id uuid)
    left join public.questions q on q.id = x.id and q.round_id = p_round_id
    where x.id is not null and q.id is null
  ) then
    raise exception 'question does not belong to this round' using errcode = '22023';
  end if;

  select array_agg(q.number order by q.number) into v_deleted
  from public.questions q
  where q.round_id = p_round_id
    and q.id not in (
      select x.id from jsonb_to_recordset(p_questions) as x(id uuid) where x.id is not null
    );

  -- 進行が始まったラウンドでは番号の振り直しになる変更を禁止する(DBでの強制)。
  -- 得点の記録(score_events.question_number)は番号で問題を指すため、後から番号がずれると
  -- 「どの問題で正解したか」の履歴が食い違う。許すのは 文面の修正 と 末尾への追加 だけ。
  if v_status <> 'NOT_STARTED' then
    if v_deleted is not null
       or exists (
         select 1
         from jsonb_to_recordset(p_questions) as x(id uuid, number integer)
         join public.questions q on q.id = x.id
         where q.number <> x.number
       )
       or exists (
         select 1
         from jsonb_to_recordset(p_questions) as x(id uuid, number integer)
         where x.id is null
           and x.number <= (select coalesce(max(q.number), 0) from public.questions q where q.round_id = p_round_id)
       )
    then
      raise exception 'round already started: question order is locked' using errcode = '22023';
    end if;
  end if;

  if v_deleted is not null and not p_allow_delete then
    return jsonb_build_object('applied', false, 'would_delete', to_jsonb(v_deleted));
  end if;

  delete from public.questions q
  where q.round_id = p_round_id
    and q.id not in (
      select x.id from jsonb_to_recordset(p_questions) as x(id uuid) where x.id is not null
    );

  update public.questions q
  set number = x.number,
      body = coalesce(x.body, ''),
      answer = coalesce(x.answer, ''),
      notes = nullif(x.notes, ''),
      status = coalesce(x.status, 'READY')::public.question_status
  from jsonb_to_recordset(p_questions) as x(id uuid, number integer, body text, answer text, notes text, status text)
  where q.id = x.id and q.round_id = p_round_id;

  insert into public.questions (tournament_id, round_id, number, body, answer, notes, status)
  select v_tournament, p_round_id, x.number, coalesce(x.body, ''), coalesce(x.answer, ''),
         nullif(x.notes, ''), coalesce(x.status, 'READY')::public.question_status
  from jsonb_to_recordset(p_questions) as x(id uuid, number integer, body text, answer text, notes text, status text)
  where x.id is null;

  select count(*) into v_count from public.questions where round_id = p_round_id;
  return jsonb_build_object('applied', true, 'count', v_count);
end;
$$;

revoke all on function public.can_read_questions(uuid) from public, anon;
revoke all on function public.can_write_questions(uuid) from public, anon;
revoke all on function public.save_round_questions(uuid, jsonb, boolean) from public, anon;
grant execute on function public.can_read_questions(uuid) to authenticated;
grant execute on function public.can_write_questions(uuid) to authenticated;
grant execute on function public.save_round_questions(uuid, jsonb, boolean) to authenticated;
