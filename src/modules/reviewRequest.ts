import { warning } from "@actions/core";
import type { getOctokit } from "@actions/github";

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

/**
 * 自分の依頼が見つからない場合は null。
 */
export const pickReviewRequestBatch = (
  events: IssueEventLike[],
  requester: string,
  me: Reviewer,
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

  const myIndex = requests
    .map(({ reviewer }) => isSameReviewer(reviewer, me))
    .lastIndexOf(true);
  if (myIndex === -1) return null;

  const isChainedToNext = (i: number): boolean =>
    requests[i + 1].at - requests[i].at <= BATCH_GAP_MS;

  let start = myIndex;
  while (start > 0 && isChainedToNext(start - 1)) start--;
  let end = myIndex;
  while (end < requests.length - 1 && isChainedToNext(end)) end++;

  const reviewers: Reviewer[] = [];
  for (const { reviewer } of requests.slice(start, end + 1)) {
    if (!reviewers.some((r) => isSameReviewer(r, reviewer))) {
      reviewers.push(reviewer);
    }
  }

  return {
    // 先頭ではなく末尾を代表にする。イベント一覧への反映が遅れて一部の実行が
    // 後続の依頼を見落としても、通知の欠落ではなく重複に倒れるため。
    isLeader: myIndex === end,
    reviewers,
  };
};

/**
 * 同時依頼を特定できない場合は通知を落とさないよう、自分 1 人だけのバッチを返す。
 */
export const fetchReviewRequestBatch = async (
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  prNumber: number,
  requester: string,
  me: Reviewer,
): Promise<ReviewRequestBatch> => {
  const alone: ReviewRequestBatch = { isLeader: true, reviewers: [me] };

  try {
    const events = await octokit.paginate(octokit.rest.issues.listEvents, {
      owner,
      repo,
      issue_number: prNumber,
      per_page: 100,
    });

    return pickReviewRequestBatch(events, requester, me) ?? alone;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    warning(
      `Failed to fetch review request events: ${reason}. Falling back to a notification per reviewer. Grant \`pull-requests: read\` to the job to combine them.`,
    );
    return alone;
  }
};
