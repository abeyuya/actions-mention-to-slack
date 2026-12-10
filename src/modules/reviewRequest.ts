import type { getOctokit } from "@actions/github";

export type Reviewer = {
  name: string;
  isTeam: boolean;
};

export type ReviewRequestBatch = {
  isLeader: boolean;
  reviewers: Reviewer[];
};

type IssueEventLike = {
  event?: string | null;
  created_at?: string | null;
  actor?: { login?: string | null } | null;
  review_requester?: { login?: string | null } | null;
  requested_reviewer?: { login?: string | null } | null;
  requested_team?: { name?: string | null } | null;
};

// 複数人への同時依頼は同一リクエストで記録されるためほぼ同時刻になる。
// 秒境界をまたぐケースと、API で 1 人ずつ連続依頼するツールを拾うための許容幅。
const BATCH_GAP_MS = 2000;

const reviewerOf = (event: IssueEventLike): Reviewer | null => {
  if (event.requested_reviewer?.login) {
    return { name: event.requested_reviewer.login, isTeam: false };
  }
  if (event.requested_team?.name) {
    return { name: event.requested_team.name, isTeam: true };
  }
  return null;
};

const isSameReviewer = (a: Reviewer, b: Reviewer): boolean =>
  a.name === b.name && a.isTeam === b.isTeam;

/**
 * `events` は作成順 (昇順) で渡すこと。自分の依頼が見つからない場合は null。
 */
export const pickReviewRequestBatch = (
  events: IssueEventLike[],
  requester: string,
  me: Reviewer,
): ReviewRequestBatch | null => {
  const requests = events.flatMap((event) => {
    if (event.event !== "review_requested") return [];
    const actor = event.review_requester?.login ?? event.actor?.login;
    if (actor !== requester) return [];
    const reviewer = reviewerOf(event);
    const at = Date.parse(event.created_at ?? "");
    if (!reviewer || Number.isNaN(at)) return [];
    return [{ reviewer, at }];
  });

  let myIndex = -1;
  for (let i = requests.length - 1; i >= 0; i--) {
    if (isSameReviewer(requests[i].reviewer, me)) {
      myIndex = i;
      break;
    }
  }
  if (myIndex === -1) return null;

  const isChained = (earlier: number, later: number): boolean =>
    requests[later].at - requests[earlier].at <= BATCH_GAP_MS;

  let start = myIndex;
  while (start > 0 && isChained(start - 1, start)) start--;
  let end = myIndex;
  while (end < requests.length - 1 && isChained(end, end + 1)) end++;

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

export const fetchReviewRequestBatch = async (
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  prNumber: number,
  requester: string,
  me: Reviewer,
): Promise<ReviewRequestBatch | null> => {
  const events = await octokit.paginate(octokit.rest.issues.listEvents, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });

  return pickReviewRequestBatch(events as IssueEventLike[], requester, me);
};
