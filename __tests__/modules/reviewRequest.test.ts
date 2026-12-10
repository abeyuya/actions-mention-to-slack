import {
  pendingReviewersOf,
  pickReviewRequestBatch,
  type Reviewer,
} from "../../src/modules/reviewRequest.js";

const user = (name: string): Reviewer => ({ name, isTeam: false });
const team = (name: string): Reviewer => ({ name, isTeam: true });

const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 4, 17, 12, 0, seconds)).toISOString();

let nextEventId = 1;

const requested = (
  reviewer: Reviewer,
  seconds: number,
  requester = "requester",
) => ({
  id: nextEventId++,
  event: "review_requested",
  created_at: at(seconds),
  actor: { login: requester },
  ...(reviewer.isTeam
    ? { requested_team: { name: reviewer.name } }
    : { requested_reviewer: { login: reviewer.name } }),
});

describe("pickReviewRequestBatch", () => {
  it("groups requests made at the same time and elects the last one as leader", () => {
    const events = [
      requested(user("alice"), 0),
      requested(team("team-a"), 0),
      requested(user("bob"), 0),
    ];
    const reviewers = [user("alice"), team("team-a"), user("bob")];

    expect(pickReviewRequestBatch(events, "requester", user("alice"))).toEqual({
      isLeader: false,
      reviewers,
    });
    expect(pickReviewRequestBatch(events, "requester", team("team-a"))).toEqual(
      { isLeader: false, reviewers },
    );
    expect(pickReviewRequestBatch(events, "requester", user("bob"))).toEqual({
      isLeader: true,
      reviewers,
    });
  });

  it("elects the same leader regardless of the order the events are returned in", () => {
    const events = [
      requested(user("alice"), 0),
      requested(user("bob"), 0),
    ].reverse();

    expect(
      pickReviewRequestBatch(events, "requester", user("alice"))?.isLeader,
    ).toBe(false);
    expect(pickReviewRequestBatch(events, "requester", user("bob"))).toEqual({
      isLeader: true,
      reviewers: [user("alice"), user("bob")],
    });
  });

  it("does not include reviewers requested earlier on the same pull request", () => {
    const events = [requested(user("alice"), 0), requested(user("bob"), 30)];

    expect(pickReviewRequestBatch(events, "requester", user("bob"))).toEqual({
      isLeader: true,
      reviewers: [user("bob")],
    });
    expect(pickReviewRequestBatch(events, "requester", user("alice"))).toEqual({
      isLeader: true,
      reviewers: [user("alice")],
    });
  });

  it("chains requests that follow each other within the gap", () => {
    const events = [
      requested(user("alice"), 0),
      requested(user("bob"), 2),
      requested(user("carol"), 4),
      requested(user("dave"), 7),
    ];

    expect(pickReviewRequestBatch(events, "requester", user("alice"))).toEqual({
      isLeader: false,
      reviewers: [user("alice"), user("bob"), user("carol")],
    });
    expect(pickReviewRequestBatch(events, "requester", user("carol"))).toEqual({
      isLeader: true,
      reviewers: [user("alice"), user("bob"), user("carol")],
    });
  });

  it("uses the latest request when the same reviewer is re-requested", () => {
    const events = [
      requested(user("alice"), 0),
      requested(user("bob"), 0),
      requested(user("alice"), 60),
    ];

    expect(pickReviewRequestBatch(events, "requester", user("alice"))).toEqual({
      isLeader: true,
      reviewers: [user("alice")],
    });
  });

  it("picks the request made at the given time when the reviewer is re-requested later", () => {
    const events = [
      requested(user("alice"), 0),
      requested(user("bob"), 0),
      requested(user("bob"), 40),
    ];

    expect(
      pickReviewRequestBatch(
        events,
        "requester",
        user("bob"),
        Date.parse(at(1)),
      ),
    ).toEqual({ isLeader: true, reviewers: [user("alice"), user("bob")] });
    expect(
      pickReviewRequestBatch(
        events,
        "requester",
        user("bob"),
        Date.parse(at(40)),
      ),
    ).toEqual({ isLeader: true, reviewers: [user("bob")] });
  });

  it("falls back to the latest request when none was made around the given time", () => {
    const events = [requested(user("alice"), 0), requested(user("alice"), 40)];

    expect(
      pickReviewRequestBatch(
        events,
        "requester",
        user("alice"),
        Date.parse(at(20)),
      ),
    ).toEqual({ isLeader: true, reviewers: [user("alice")] });
  });

  it("ignores other event types and requests made by someone else", () => {
    const events = [
      requested(user("alice"), 0, "someone_else"),
      { event: "labeled", created_at: at(0), actor: { login: "requester" } },
      requested(user("bob"), 0),
    ];

    expect(pickReviewRequestBatch(events, "requester", user("bob"))).toEqual({
      isLeader: true,
      reviewers: [user("bob")],
    });
  });

  it("distinguishes a team from a user with the same name", () => {
    const events = [requested(user("core"), 0), requested(team("core"), 0)];

    expect(pickReviewRequestBatch(events, "requester", user("core"))).toEqual({
      isLeader: false,
      reviewers: [user("core"), team("core")],
    });
  });

  it("returns null when the request of this run is not in the events", () => {
    const events = [requested(user("alice"), 0)];

    expect(pickReviewRequestBatch(events, "requester", user("bob"))).toBeNull();
    expect(pickReviewRequestBatch([], "requester", user("bob"))).toBeNull();
  });
});

describe("pendingReviewersOf", () => {
  it("lists the requested users and teams of the pull request", () => {
    expect(
      pendingReviewersOf({
        requested_reviewers: [{ login: "alice" }, { login: null }],
        requested_teams: [{ name: "core" }],
      }),
    ).toEqual([user("alice"), team("core")]);
    expect(pendingReviewersOf(undefined)).toEqual([]);
  });
});
