import { debug, warning } from "@actions/core";
import type { getOctokit } from "@actions/github";
import { sleep } from "./sleep.js";

export type Reviewer = {
  name: string;
  isTeam: boolean;
};

type ReviewRequestBatch = {
  isLeader: boolean;
  reviewers: Reviewer[];
};

type ReviewRequestTarget = {
  requested_reviewer?: { login?: string | null } | null;
  requested_team?: { name?: string | null } | null;
};

type IssueEventLike = ReviewRequestTarget & {
  id?: number | null;
  event?: string | null;
  created_at?: string | null;
  actor?: { login?: string | null } | null;
  review_requester?: { login?: string | null } | null;
};

// 複数人への同時依頼は同一リクエストで記録されるためほぼ同時刻になる。
// 秒境界をまたぐケースと、API で 1 人ずつ連続依頼するツールを拾うための許容幅。
const BATCH_GAP_MS = 2000;

// 取得に失敗した・自分の依頼をまだ読めないときの送り先は、以前から依頼中の人も
// 含めて重複しやすいため、その前に取り直す。
const RETRY_DELAYS_MS = [1000, 2000];

export const reviewerOf = (target: ReviewRequestTarget): Reviewer | null => {
  if (target.requested_reviewer?.login) {
    return { name: target.requested_reviewer.login, isTeam: false };
  }
  if (target.requested_team?.name) {
    return { name: target.requested_team.name, isTeam: true };
  }
  return null;
};

const isSameReviewer = (a: Reviewer, b: Reviewer): boolean =>
  a.name === b.name && a.isTeam === b.isTeam;

const uniqReviewers = (reviewers: Reviewer[]): Reviewer[] =>
  reviewers.filter(
    (reviewer, i) =>
      reviewers.findIndex((r) => isSameReviewer(r, reviewer)) === i,
  );

type PullRequestLike = {
  requested_reviewers?: { login?: string | null }[] | null;
  requested_teams?: { name?: string | null }[] | null;
};

export const pendingReviewersOf = (
  pullRequest: PullRequestLike | undefined,
): Reviewer[] => [
  ...(pullRequest?.requested_reviewers ?? []).flatMap((r) =>
    r.login ? [{ name: r.login, isTeam: false }] : [],
  ),
  ...(pullRequest?.requested_teams ?? []).flatMap((t) =>
    t.name ? [{ name: t.name, isTeam: true }] : [],
  ),
];

/**
 * 自分の依頼が見つからない場合は null。
 * `requestedAt` は実行を起動した依頼の時刻 (ms)。同じレビュアーへの依頼が複数ある
 * ときに、起動元の依頼を特定するために使う。
 */
export const pickReviewRequestBatch = (
  events: IssueEventLike[],
  requester: string,
  me: Reviewer,
  requestedAt = Number.NaN,
): ReviewRequestBatch | null => {
  // 同時依頼は created_at が同値になる。代表の判定が実行ごとに食い違うと通知が
  // 欠落するため、レスポンスの並びに頼らず id で順序を確定させる。
  const ordered = [...events].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

  const requests = ordered.flatMap((event) => {
    if (event.event !== "review_requested") return [];
    const actor = event.review_requester?.login ?? event.actor?.login;
    if (actor !== requester) return [];
    const reviewer = reviewerOf(event);
    const at = Date.parse(event.created_at ?? "");
    if (!reviewer || Number.isNaN(at)) return [];
    return [{ reviewer, at }];
  });

  const mine = requests.map(({ reviewer }) => isSameReviewer(reviewer, me));
  // 実行がキュー待ちの間に同じレビュアーが再依頼されると、最新の依頼は別の実行の
  // ものになる。起動元の依頼を取り違えると元のグループの通知が欠落する。
  const triggeredIndex = requests
    .map(({ at }, i) => mine[i] && Math.abs(at - requestedAt) <= BATCH_GAP_MS)
    .lastIndexOf(true);
  const myIndex =
    triggeredIndex === -1 ? mine.lastIndexOf(true) : triggeredIndex;
  if (myIndex === -1) return null;

  const isChainedToNext = (i: number): boolean =>
    requests[i + 1].at - requests[i].at <= BATCH_GAP_MS;

  let start = myIndex;
  while (start > 0 && isChainedToNext(start - 1)) start--;
  let end = myIndex;
  while (end < requests.length - 1 && isChainedToNext(end)) end++;

  const reviewers = uniqReviewers(
    requests.slice(start, end + 1).map(({ reviewer }) => reviewer),
  );

  return {
    // 先頭ではなく末尾を代表にする。イベント一覧への反映が遅れて一部の実行が
    // 後続の依頼を見落としても、通知の欠落ではなく重複に倒れるため。
    isLeader: myIndex === end,
    reviewers,
  };
};

/**
 * 同時依頼を特定できない場合、反映の遅れや一時的な失敗なら `pending` (イベント発生
 * 時点で依頼中のレビュアー) と自分を、権限不足などでは自分 1 人だけを返す。
 */
export const fetchReviewRequestBatch = async (
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  prNumber: number,
  requester: string,
  me: Reviewer,
  pending: Reviewer[],
  requestedAt?: number,
): Promise<ReviewRequestBatch> => {
  const alone = { isLeader: true, reviewers: [me] };
  // 代表の実行が自分の依頼を特定できなくても、他の実行は代表が通知すると判断して
  // 投稿を見送る。同時依頼の分はまとめてイベント一覧に反映されるため、一覧に頼らず
  // payload の依頼中レビュアー全員に送る。以前から依頼中の人への重複は許容する。
  const everyPending = {
    isLeader: true,
    reviewers: uniqReviewers([...pending, me]),
  };

  for (let attempt = 0; ; attempt++) {
    const delay = RETRY_DELAYS_MS[attempt];

    try {
      const events = await octokit.paginate(octokit.rest.issues.listEvents, {
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100,
      });

      const batch = pickReviewRequestBatch(events, requester, me, requestedAt);
      if (batch) return batch;
      if (delay === undefined) {
        // 自分の依頼が見えているのに依頼者が一致しないなら、反映の遅れではない。
        // 他の実行も同じく特定できず各自が送るため、全員に広げると重複が増えるだけになる。
        if (isRequestedAround(events, me, requestedAt)) {
          debug(
            "The review request of this run was made by someone other than the sender",
          );
          return alone;
        }
        debug(
          "The review request of this run is not in the pull request events",
        );
        return everyPending;
      }
    } catch (e) {
      // 一時的な 404 もあり得るため、権限不足かどうかは取り直しきってから判断する。
      if (delay === undefined) {
        // 権限不足は全実行で同じく失敗し、どの実行も投稿を見送らない。
        const isPermanent = isPermissionError(e);
        const reason = e instanceof Error ? e.message : String(e);
        warning(
          isPermanent
            ? `Failed to fetch review request events: ${reason}. Falling back to a notification per reviewer. Grant \`pull-requests: read\` to the job to combine them.`
            : `Failed to fetch review request events: ${reason}. Falling back to notifying every pending reviewer of this pull request.`,
        );
        return isPermanent ? alone : everyPending;
      }
    }

    await sleep(delay);
  }
};

// secondary rate limit も 403 で返る。代表の実行だけで起こり得るため権限不足と区別する。
const isPermissionError = (e: unknown): boolean => {
  if (typeof e !== "object" || e === null || !("status" in e)) return false;
  if (![401, 403, 404].includes(Number(e.status))) return false;
  const message = e instanceof Error ? e.message : "";
  const headers =
    "response" in e &&
    typeof e.response === "object" &&
    e.response !== null &&
    "headers" in e.response
      ? (e.response.headers as Record<string, string | undefined>)
      : {};
  return !(
    /rate limit/i.test(message) ||
    headers["retry-after"] !== undefined ||
    headers["x-ratelimit-remaining"] === "0"
  );
};

const isRequestedAround = (
  events: IssueEventLike[],
  me: Reviewer,
  requestedAt = Number.NaN,
): boolean =>
  events.some((event) => {
    if (event.event !== "review_requested") return false;
    const reviewer = reviewerOf(event);
    return (
      reviewer !== null &&
      isSameReviewer(reviewer, me) &&
      // 起動元の時刻が分からなければ、時刻で絞らずに判断する
      (Number.isNaN(requestedAt) ||
        Math.abs(Date.parse(event.created_at ?? "") - requestedAt) <=
          BATCH_GAP_MS)
    );
  });
