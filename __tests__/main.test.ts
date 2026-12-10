import { warning } from "@actions/core";
import type { context } from "@actions/github";
import { vi } from "vitest";

import {
  type AllInputs,
  arrayDiff,
  convertToSlackUsername,
  execCommentToAuthor,
  execMentionNotification,
  execNormalMention,
  execPostError,
  execPrReviewRequestedMention,
  execReviewReminder,
  execReviewSubmittedMention,
  parseIgnoredTerms,
} from "../src/main.js";

import { prApprovePayload } from "./fixture/real-payload-20211024-pr-approve.js";
import { attachmentSectionTexts } from "./fixture/slackBlocks.js";

vi.mock("@actions/core", async () => {
  const actual =
    await vi.importActual<typeof import("@actions/core")>("@actions/core");
  return {
    ...actual,
    warning: vi.fn(),
    debug: vi.fn(),
    setFailed: vi.fn(),
  };
});

describe("src/main", () => {
  describe("arrayDiff", () => {
    it("should return empty array when the same array is given", () => {
      const a = [1, 2, 3];
      const b = [1, 2, 3];
      expect(arrayDiff(a, b)).toEqual([]);
    });

    it("should return empty array when b is big", () => {
      const a = [1, 2, 3];
      const b = [1, 2, 3, 4];
      expect(arrayDiff(a, b)).toEqual([]);
    });

    it("should return diff array when a is big", () => {
      const a = [1, 2, 3, 4];
      const b = [1, 2, 3];
      expect(arrayDiff(a, b)).toEqual([4]);
    });
  });

  describe("parseIgnoredTerms", () => {
    it("splits on commas and trims surrounding whitespace", () => {
      expect(parseIgnoredTerms("wip, release ,  hold")).toEqual([
        "wip",
        "release",
        "hold",
      ]);
    });

    it("drops empty entries from extra commas", () => {
      expect(parseIgnoredTerms("wip,,, ,release")).toEqual(["wip", "release"]);
    });

    it("returns an empty array for undefined or empty input", () => {
      expect(parseIgnoredTerms(undefined)).toEqual([]);
      expect(parseIgnoredTerms("")).toEqual([]);
      expect(parseIgnoredTerms("   ")).toEqual([]);
    });
  });

  describe("convertToSlackUsername", () => {
    const mapping = {
      github_user_1: "slack_user_1",
      github_user_2: "slack_user_2",
    };

    it("should return hits slack member ids", async () => {
      const result = convertToSlackUsername(
        ["github_user_1", "github_user_2"],
        mapping,
      );

      expect(result).toEqual(["slack_user_1", "slack_user_2"]);
    });

    it("should return empty when no listed github_user", async () => {
      const result = convertToSlackUsername(
        ["github_user_not_listed"],
        mapping,
      );

      expect(result).toEqual([]);
    });

    it("resolves a username written in a different letter case", () => {
      expect(
        convertToSlackUsername(["GitHub_User_1", "GITHUB_USER_2"], mapping),
      ).toEqual(["slack_user_1", "slack_user_2"]);
    });

    it("returns a Slack ID once when the same user is written in several letter cases", () => {
      expect(
        convertToSlackUsername(["github_user_1", "Github_User_1"], mapping),
      ).toEqual(["slack_user_1"]);
    });

    it.each([
      "constructor",
      "toString",
      "valueOf",
      "__proto__",
    ])("does not resolve %s to a member of Object.prototype", (githubUsername) => {
      expect(convertToSlackUsername([githubUsername], mapping)).toEqual([]);
    });
  });

  describe("execPrReviewRequestedMention", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const dummyMapping = {
      github_user_1: "slack_user_1",
      github_user_2: "slack_user_2",
      github_team_1: "slack_usergroup_1",
    };

    const buildPayload = (
      requested: Partial<typeof context.payload>,
    ): Partial<typeof context.payload> => ({
      ...requested,
      pull_request: {
        title: "pr_title",
        html_url: "pr_url",
        number: 1,
      },
      repository: {
        full_name: "abeyuya/github-actions-test",
        name: "github-actions-test",
        owner: {
          login: "abeyuya",
        },
      },
      sender: {
        login: "sender_github_username",
        type: "sender_type",
      },
    });

    let nextEventId = 1;
    const requestEvent = (
      requested: Record<string, unknown>,
      createdAt = "2026-05-17T12:00:00Z",
    ) => ({
      id: nextEventId++,
      event: "review_requested",
      created_at: createdAt,
      actor: { login: "sender_github_username" },
      ...requested,
    });

    // 取得ごとの結果を順に返し、尽きたら最後の結果を返し続ける
    const buildOctokit = (...results: (unknown[] | Error)[]) => {
      let call = 0;
      const paginate = vi.fn(async () => {
        const result = results[Math.min(call++, results.length - 1)] ?? [];
        if (result instanceof Error) throw result;
        return result;
      });
      return {
        paginate,
        rest: { issues: { listEvents: vi.fn() } },
      } as any;
    };

    // リトライ待ちの sleep を実時間で待たないよう、タイマーを進めきってから結果を受け取る
    const exec = async (
      ...args: Parameters<typeof execPrReviewRequestedMention>
    ) => {
      const result = execPrReviewRequestedMention(...args);
      await vi.runAllTimersAsync();
      return result;
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(warning).mockClear();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const expectedHeadlineTail =
      "sender_github_username requested your review on <pr_url|[github-actions-test#1] pr_title>";

    it("should call postToSlack if requested_user is listed in mapping", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      await exec(
        buildPayload({ requested_reviewer: { login: "github_user_1" } }),
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit([
          requestEvent({ requested_reviewer: { login: "github_user_1" } }),
        ]),
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);

      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toEqual(`<@slack_user_1> ${expectedHeadlineTail}`);
    });

    it("should not call postToSlack if requested_user is not listed in mapping", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      await exec(
        buildPayload({
          requested_reviewer: { login: "github_user_not_linsted" },
        }),
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit(),
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
    });

    it("should call postToSlack if requested_user is team account", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      await exec(
        buildPayload({ requested_team: { name: "github_team_1" } }),
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit(),
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);

      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toEqual(
        `<!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
      );
    });

    it.each([
      {
        title: "a reviewer",
        requested: { requested_reviewer: { login: "GitHub_User_1" } },
        expectedMention: "<@slack_user_1>",
      },
      {
        title: "a team",
        requested: { requested_team: { name: "GitHub_Team_1" } },
        expectedMention: "<!subteam^slack_usergroup_1>",
      },
    ])("mentions $title whose name differs from the mapping key in letter case", async ({
      requested,
      expectedMention,
    }) => {
      const slackMock = { postToSlack: vi.fn() };

      await exec(
        buildPayload(requested),
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit([requestEvent(requested)]),
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
        `${expectedMention} ${expectedHeadlineTail}`,
      );
    });

    it("should not call postToSlack if requested_user is named like a member of Object.prototype", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const requested = { requested_reviewer: { login: "constructor" } };

      await exec(
        buildPayload(requested),
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit([requestEvent(requested)]),
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
    });

    describe("when several reviewers are requested at once", () => {
      const batchEvents = [
        requestEvent({ requested_reviewer: { login: "github_user_1" } }),
        requestEvent({
          requested_reviewer: { login: "github_user_not_listed" },
        }),
        requestEvent({ requested_team: { name: "github_team_1" } }),
        requestEvent({ requested_reviewer: { login: "github_user_2" } }),
      ];

      it("posts one message mentioning every mapped reviewer from the last request's run", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const octokit = buildOctokit(batchEvents);

        await exec(
          buildPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          octokit,
        );

        expect(octokit.paginate).toHaveBeenCalledWith(
          octokit.rest.issues.listEvents,
          {
            owner: "abeyuya",
            repo: "github-actions-test",
            issue_number: 1,
            per_page: 100,
          },
        );
        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <!subteam^slack_usergroup_1> <@slack_user_2> ${expectedHeadlineTail}`,
        );
      });

      it("does not post from the other runs", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        await exec(
          buildPayload({ requested_reviewer: { login: "github_user_1" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit(batchEvents),
        );
        await exec(
          buildPayload({ requested_team: { name: "github_team_1" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit(batchEvents),
        );

        expect(slackMock.postToSlack).not.toHaveBeenCalled();
      });

      it("still posts for the others when the last request's reviewer is not in mapping", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        await exec(
          buildPayload({
            requested_reviewer: { login: "github_user_not_listed" },
          }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit([
            requestEvent({ requested_reviewer: { login: "github_user_1" } }),
            requestEvent({
              requested_reviewer: { login: "github_user_not_listed" },
            }),
          ]),
        );

        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> ${expectedHeadlineTail}`,
        );
      });
    });

    it("mentions a Slack ID once when several reviewers map to it", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      await exec(
        buildPayload({ requested_reviewer: { login: "github_user_2" } }),
        dummyInputs,
        { github_user_1: "slack_user_1", github_user_2: "slack_user_1" },
        slackMock,
        buildOctokit([
          requestEvent({ requested_reviewer: { login: "github_user_1" } }),
          requestEvent({ requested_reviewer: { login: "github_user_2" } }),
        ]),
      );

      expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
        `<@slack_user_1> ${expectedHeadlineTail}`,
      );
    });

    it("picks the request that triggered the run when the reviewer is re-requested later", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      await exec(
        {
          ...buildPayload({ requested_reviewer: { login: "github_user_2" } }),
          pull_request: {
            title: "pr_title",
            html_url: "pr_url",
            number: 1,
            updated_at: "2026-05-17T12:00:00Z",
          },
        },
        dummyInputs,
        dummyMapping,
        slackMock,
        buildOctokit([
          requestEvent({ requested_reviewer: { login: "github_user_1" } }),
          requestEvent({ requested_reviewer: { login: "github_user_2" } }),
          requestEvent(
            { requested_reviewer: { login: "github_user_2" } },
            "2026-05-17T12:00:40Z",
          ),
        ]),
      );

      expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
        `<@slack_user_1> <@slack_user_2> ${expectedHeadlineTail}`,
      );
    });

    it("retries when the events can not be fetched or do not contain this run's request yet", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };
      const octokit = buildOctokit(
        new Error("secondary rate limit"),
        [requestEvent({ requested_reviewer: { login: "github_user_1" } })],
        [
          requestEvent({ requested_reviewer: { login: "github_user_1" } }),
          requestEvent({ requested_reviewer: { login: "github_user_2" } }),
        ],
      );

      await exec(
        buildPayload({ requested_reviewer: { login: "github_user_2" } }),
        dummyInputs,
        dummyMapping,
        slackMock,
        octokit,
      );

      expect(octokit.paginate).toHaveBeenCalledTimes(3);
      expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
        `<@slack_user_1> <@slack_user_2> ${expectedHeadlineTail}`,
      );
      expect(warning).not.toHaveBeenCalled();
    });

    it("posts a message per reviewer when the token can not read the events", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };
      const forbidden = Object.assign(
        new Error("Resource not accessible by integration"),
        { status: 403 },
      );

      for (const login of ["github_user_1", "github_user_2"]) {
        const octokit = buildOctokit(forbidden);
        const payload = buildPayload({ requested_reviewer: { login } });
        await exec(
          {
            ...payload,
            pull_request: {
              ...payload.pull_request,
              requested_reviewers: [
                { login: "github_user_1" },
                { login: "github_user_2" },
              ],
            },
          },
          dummyInputs,
          dummyMapping,
          slackMock,
          octokit,
        );
        expect(octokit.paginate).toHaveBeenCalledTimes(3);
      }

      expect(slackMock.postToSlack.mock.calls.map((call) => call[1])).toEqual([
        `<@slack_user_1> ${expectedHeadlineTail}`,
        `<@slack_user_2> ${expectedHeadlineTail}`,
      ]);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Resource not accessible by integration"),
      );
    });

    describe("when the last request's run can not identify its request", () => {
      const pendingPayload = (requested: Partial<typeof context.payload>) => {
        const payload = buildPayload(requested);
        return {
          ...payload,
          pull_request: {
            ...payload.pull_request,
            updated_at: "2026-05-17T12:00:00Z",
            requested_reviewers: [
              { login: "github_user_1" },
              { login: "github_user_2" },
            ],
            requested_teams: [{ name: "github_team_1" }],
          },
        };
      };

      it("notifies every pending reviewer so the others that saw the batch are not dropped", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const batch = [
          requestEvent({ requested_reviewer: { login: "github_user_1" } }),
          requestEvent({ requested_reviewer: { login: "github_user_2" } }),
        ];

        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit([]),
        );
        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_1" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit(batch),
        );

        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> <!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
        );
      });

      it("retries a 404 before treating it as missing permission", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const octokit = buildOctokit(
          Object.assign(new Error("Not Found"), { status: 404 }),
          [
            requestEvent({ requested_reviewer: { login: "github_user_1" } }),
            requestEvent({ requested_reviewer: { login: "github_user_2" } }),
          ],
        );

        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          octokit,
        );

        expect(octokit.paginate).toHaveBeenCalledTimes(2);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> ${expectedHeadlineTail}`,
        );
      });

      it("notifies every pending reviewer when the request time is unknown, as an older request can not be told apart", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const payload = pendingPayload({
          requested_reviewer: { login: "github_user_2" },
        });

        await exec(
          {
            ...payload,
            pull_request: { ...payload.pull_request, updated_at: undefined },
          },
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit([
            {
              ...requestEvent(
                { requested_reviewer: { login: "github_user_2" } },
                "2026-04-17T12:00:00Z",
              ),
              actor: { login: "someone_else" },
            },
          ]),
        );

        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> <!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
        );
      });

      it.each([
        ["retry-after", { "retry-after": "60" }],
        ["x-ratelimit-remaining", { "x-ratelimit-remaining": "0" }],
      ])("treats a 403 with the %s header as a temporary failure", async (_, headers) => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const octokit = buildOctokit(
          Object.assign(new Error("Forbidden"), {
            status: 403,
            response: { headers },
          }),
        );

        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          octokit,
        );

        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> <!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
        );
      });

      it("treats a secondary rate limit as a temporary failure", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };
        const octokit = buildOctokit(
          Object.assign(new Error("You have exceeded a secondary rate limit"), {
            status: 403,
          }),
        );

        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          octokit,
        );

        expect(octokit.paginate).toHaveBeenCalledTimes(3);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> <!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
        );
      });

      it("notifies only its reviewer when its request is visible but made by someone else", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        await exec(
          pendingPayload({ requested_reviewer: { login: "github_user_2" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit([
            {
              ...requestEvent({
                requested_reviewer: { login: "github_user_2" },
              }),
              actor: { login: "someone_else" },
            },
          ]),
        );

        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_2> ${expectedHeadlineTail}`,
        );
      });

      it("notifies every pending reviewer when the events can not be fetched", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        await exec(
          pendingPayload({ requested_team: { name: "github_team_1" } }),
          dummyInputs,
          dummyMapping,
          slackMock,
          buildOctokit(new Error("Server Error")),
        );

        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toEqual(
          `<@slack_user_1> <@slack_user_2> <!subteam^slack_usergroup_1> ${expectedHeadlineTail}`,
        );
      });
    });
  });

  describe("execNormalMention", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "./path/to/yaml",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const dummyMapping = {
      github_user_1: "slack_user_1",
    };

    it("should call postToSlack if requested_user is listed in mapping", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      const dummyPayload: Partial<typeof context.payload> = {
        action: "submitted",
        review: {
          body: "@github_user_1 LGTM!",
          html_url: "review_comment_url",
        },
        pull_request: {
          title: "pr_title",
          number: 1,
        },
        repository: {
          full_name: "abeyuya/github-actions-test",
          name: "github-actions-test",
          owner: { login: "abeyuya" },
        },
        sender: {
          login: "sender_github_username",
          type: "sender_type",
        },
      };

      await execNormalMention(
        dummyPayload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);

      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toMatch("<@slack_user_1>");
      expect(call[1]).toMatch(
        "sender_github_username mentioned you in <review_comment_url|[github-actions-test#1] pr_title>",
      );
      // body should not be quoted with > any more, and should live in an attachment
      expect(call[1]).not.toMatch("> @github_user_1 LGTM!");
      expect(attachmentSectionTexts(call[2].attachments)).toEqual([
        ["@github_user_1 LGTM!"],
      ]);
    });

    it("should not call postToSlack if requested_user is not listed in mapping", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      const dummyPayload: Partial<typeof context.payload> = {
        action: "submitted",
        review: {
          body: "@github_user_1 LGTM!",
          html_url: "review_comment_url",
        },
        pull_request: {
          title: "pr_title",
          number: 1,
        },
        repository: {
          full_name: "abeyuya/github-actions-test",
          name: "github-actions-test",
          owner: { login: "abeyuya" },
        },
        sender: {
          login: "sender_github_username",
          type: "sender_type",
        },
      };

      await execNormalMention(
        dummyPayload,
        dummyInputs,
        {
          some_github_user: "some_slack_user_id",
        },
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
    });

    const buildCommentPayload = (
      body: string,
    ): Partial<typeof context.payload> => ({
      action: "created",
      issue: {
        title: "issue_title",
        number: 1,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      comment: { body, html_url: "comment_url" } as any,
      repository: {
        full_name: "abeyuya/github-actions-test",
        name: "github-actions-test",
        owner: { login: "abeyuya" },
      },
      sender: { login: "sender_github_username", type: "User" },
    });

    it("should call postToSlack if the mention differs from the mapping key in letter case", async () => {
      const slackMock = { postToSlack: vi.fn() };

      await execNormalMention(
        buildCommentPayload("@GitHub_User_1 please review"),
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@slack_user_1> +sender_github_username mentioned you in /,
      );
    });

    it.each([
      "/** @constructor */",
      "call @toString or @valueOf",
      "@__proto__",
      "@hasOwnProperty @isPrototypeOf",
    ])("should not call postToSlack for %s", async (body) => {
      const slackMock = { postToSlack: vi.fn() };

      await execNormalMention(
        buildCommentPayload(body),
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
    });

    describe("with execReviewSubmittedMention", () => {
      describe("no mention in body", () => {
        it("should not call slack post", async () => {
          const slackMock = {
            postToSlack: vi.fn(),
          };

          await execNormalMention(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            prApprovePayload as any,
            dummyInputs,
            {
              "abeyuya-bot": "pr_owner_slack_user_id",
            },
            slackMock,
          );

          expect(slackMock.postToSlack).not.toHaveBeenCalled();
        });
      });

      describe("another user mention in body", () => {
        it("should call slack post", async () => {
          const slackMock = {
            postToSlack: vi.fn(),
          };

          const overwritePayload = structuredClone(prApprovePayload);
          overwritePayload.review.body =
            "this is approve comment. @github_user hello";

          await execNormalMention(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            overwritePayload as any,
            dummyInputs,
            {
              "abeyuya-bot": "pr_owner_slack_user_id",
              github_user: "slack_user_id_1",
            },
            slackMock,
          );

          expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        });
      });
    });

    describe("edited event", () => {
      const buildEditedCommentPayload = (
        body: string,
        changes: Record<string, unknown> | undefined,
      ): Partial<typeof context.payload> => ({
        action: "edited",
        changes,
        issue: {
          title: "issue_title",
          number: 1,
        },
        comment: {
          id: 1,
          body,
          html_url: "comment_url",
        },
        repository: {
          full_name: "abeyuya/github-actions-test",
          name: "github-actions-test",
          owner: { login: "abeyuya" },
        },
        sender: {
          login: "sender_github_username",
          type: "User",
        },
      });

      const mapping = {
        github_user_1: "slack_user_1",
        github_user_2: "slack_user_2",
      };

      it.each([
        {
          title: "mentions only the users added by the edit",
          body: "@github_user_1 @github_user_2 fixed typo",
          changes: { body: { from: "@github_user_1 fixed tyop" } },
          expected: "<@slack_user_2>",
        },
        {
          title: "does not post when the edit adds no mention",
          body: "@github_user_1 fixed typo",
          changes: { body: { from: "@github_user_1 fixed tyop" } },
          expected: null,
        },
        {
          title:
            "does not post when the edit only changes the letter case of a mention",
          body: "@github_user_1 hello",
          changes: { body: { from: "@Github_User_1 hello" } },
          expected: null,
        },
        {
          title: "does not post when the edit only removes a mention",
          body: "@github_user_1 hello",
          changes: { body: { from: "@github_user_1 @github_user_2 hello" } },
          expected: null,
        },
        {
          title: "does not post when the body was not edited (e.g. title only)",
          body: "@github_user_1 hello",
          changes: { title: { from: "old title" } },
          expected: null,
        },
        {
          title: "mentions everyone when the previous body was empty",
          body: "@github_user_1 hello",
          changes: { body: { from: null } },
          expected: "<@slack_user_1>",
        },
        {
          title: "mentions everyone when the payload does not say what changed",
          body: "@github_user_1 hello",
          changes: undefined,
          expected: "<@slack_user_1>",
        },
      ])("$title", async ({ body, changes, expected }) => {
        const slackMock = { postToSlack: vi.fn() };

        await execNormalMention(
          buildEditedCommentPayload(body, changes),
          dummyInputs,
          mapping,
          slackMock,
        );

        if (expected === null) {
          expect(slackMock.postToSlack).not.toHaveBeenCalled();
          return;
        }

        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
          new RegExp(`^${expected} sender_github_username mentioned you in `),
        );
      });

      it.each([
        {
          title: "mentions only the users added to a pull request body",
          changes: { body: { from: "cc @github_user_1" } },
          expected: "<@slack_user_2>",
        },
        {
          title: "does not post when only the pull request title was edited",
          changes: { title: { from: "old title" } },
          expected: null,
        },
      ])("$title", async ({ changes, expected }) => {
        const slackMock = { postToSlack: vi.fn() };
        const payload: Partial<typeof context.payload> = {
          action: "edited",
          changes,
          pull_request: {
            number: 1,
            title: "pr_title",
            body: "cc @github_user_1 @github_user_2",
            html_url: "pr_url",
          },
          repository: {
            full_name: "abeyuya/github-actions-test",
            name: "github-actions-test",
            owner: { login: "abeyuya" },
          },
          sender: { login: "sender_github_username", type: "User" },
        };

        await execNormalMention(payload, dummyInputs, mapping, slackMock);

        if (expected === null) {
          expect(slackMock.postToSlack).not.toHaveBeenCalled();
          return;
        }

        expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
        expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
          new RegExp(`^${expected} sender_github_username mentioned you in `),
        );
      });
    });

    describe("unsupported event", () => {
      it.each([
        "closed",
        "reopened",
        "ready_for_review",
        "synchronize",
      ])("should not call postToSlack for pull_request.%s", async (action) => {
        const slackMock = { postToSlack: vi.fn() };

        const dummyPayload: Partial<typeof context.payload> = {
          action,
          pull_request: {
            body: "@github_user_1 hi",
            title: "pr_title",
            html_url: "pr_url",
            number: 1,
          },
          sender: {
            login: "sender_github_username",
            type: "User",
          },
        };

        await execNormalMention(
          dummyPayload,
          dummyInputs,
          dummyMapping,
          slackMock,
        );

        expect(slackMock.postToSlack).not.toHaveBeenCalled();
      });
    });
  });

  describe("execReviewSubmittedMention", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const dummyMapping = {
      "abeyuya-bot": "pr_owner_slack_user",
    };

    it.each([
      {
        state: "approved",
        body: "approve comment",
        expectedPhrase: "abeyuya approved",
      },
      {
        state: "changes_requested",
        body: "please fix this",
        expectedPhrase: "abeyuya requested changes on",
      },
      {
        state: "commented",
        body: "just a comment",
        expectedPhrase: "abeyuya commented on",
      },
    ])("should send slack mention with $state wording", async ({
      state,
      body,
      expectedPhrase,
    }) => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      const overwritePayload = structuredClone(prApprovePayload);
      overwritePayload.review.state = state;
      overwritePayload.review.body = body;

      const result = await execReviewSubmittedMention(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        overwritePayload as any,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(result).toEqual("pr_owner_slack_user");

      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toMatch("<@pr_owner_slack_user>");
      expect(call[1]).toMatch(expectedPhrase);
      expect(call[1]).toMatch(
        "<https://github.com/abeyuya/github-actions-test/pull/11#pullrequestreview-787479727|[github-actions-test#11] Update mention-to-slack.yml>",
      );
      expect(attachmentSectionTexts(call[2].attachments)).toEqual([[body]]);
      expect(call[1]).not.toMatch(`> ${body}`);
    });

    it("should send slack mention when the PR author's login differs from the mapping key in letter case", async () => {
      const slackMock = { postToSlack: vi.fn() };

      const result = await execReviewSubmittedMention(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        prApprovePayload as any,
        dummyInputs,
        { "Abeyuya-Bot": "pr_owner_slack_user" },
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(result).toEqual("pr_owner_slack_user");
    });

    it("mentions the users in the review body in the same message, the PR author only once", async () => {
      const slackMock = {
        postToSlack: vi.fn(),
      };

      const overwritePayload = structuredClone(prApprovePayload);
      overwritePayload.review.body =
        "@abeyuya-bot LGTM. @github_user please check too. @github_user";

      await execReviewSubmittedMention(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        overwritePayload as any,
        dummyInputs,
        { ...dummyMapping, github_user: "slack_user_id_1" },
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@pr_owner_slack_user> <@slack_user_id_1> abeyuya approved /,
      );
    });

    describe("when the reviewer is the PR author (self-review)", () => {
      it("should not post to slack and return null", async () => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        const overwritePayload = structuredClone(prApprovePayload);
        overwritePayload.sender.login = "abeyuya-bot";

        const result = await execReviewSubmittedMention(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          overwritePayload as any,
          dummyInputs,
          dummyMapping,
          slackMock,
        );

        expect(slackMock.postToSlack).not.toHaveBeenCalled();
        expect(result).toBeNull();
      });
    });

    describe("when review action is unsupported (e.g. edited / dismissed)", () => {
      it.each([
        "edited",
        "dismissed",
      ])("should not post to slack and return null for %s", async (action) => {
        const slackMock = {
          postToSlack: vi.fn(),
        };

        const overwritePayload = structuredClone(prApprovePayload);
        overwritePayload.action = action;

        const result = await execReviewSubmittedMention(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          overwritePayload as any,
          dummyInputs,
          dummyMapping,
          slackMock,
        );

        expect(slackMock.postToSlack).not.toHaveBeenCalled();
        expect(result).toBeNull();
      });
    });
  });

  describe("execCommentToAuthor", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const dummyMapping = {
      pr_author_github: "pr_author_slack",
    };

    const buildIssueCommentOnPrPayload = (
      overrides: {
        action?: string;
        authorLogin?: string;
        senderLogin?: string;
        senderType?: string;
        body?: string;
      } = {},
    ): Partial<typeof context.payload> => ({
      action: overrides.action ?? "created",
      issue: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pull_request: { html_url: "pr_url" } as any,
        user: { login: overrides.authorLogin ?? "pr_author_github" },
        title: "pr_title",
        number: 7,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      comment: {
        body: overrides.body ?? "great work!",
        html_url: "comment_url",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      repository: {
        full_name: "owner/repo-name",
        name: "repo-name",
        owner: { login: "owner" },
      },
      sender: {
        login: overrides.senderLogin ?? "commenter_github",
        type: overrides.senderType ?? "User",
      },
    });

    it("should notify the PR author for an issue_comment on a PR", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({ body: "looks good" });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(result).toEqual("pr_author_slack");

      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toMatch("<@pr_author_slack>");
      expect(call[1]).toMatch("commenter_github commented on");
      expect(call[1]).toMatch("<comment_url|[repo-name#7] pr_title>");
      expect(attachmentSectionTexts(call[2].attachments)).toEqual([
        ["looks good"],
      ]);
    });

    it("should not notify for a pull_request_review_comment (delegated to execReviewSubmittedMention)", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload: Partial<typeof context.payload> = {
        action: "created",
        pull_request: {
          user: { login: "pr_author_github" },
          title: "pr_title",
          number: 1,
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        comment: { body: "inline", html_url: "review_comment_url" } as any,
        sender: { login: "commenter_github", type: "User" },
      };

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify for a comment on an Issue (no pull_request field)", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload: Partial<typeof context.payload> = {
        action: "created",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        issue: {
          user: { login: "pr_author_github" },
          title: "issue_title",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        comment: {
          body: "hi",
          html_url: "comment_url",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        sender: { login: "commenter_github", type: "User" },
      };

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify when the commenter is the PR author (self-comment)", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({
        senderLogin: "pr_author_github",
      });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify when the sender is a Bot by default", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({
        senderLogin: "dependabot[bot]",
        senderType: "Bot",
      });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should notify when the sender is a Bot and notifyBotComment is true", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({
        senderLogin: "dependabot[bot]",
        senderType: "Bot",
      });

      const result = await execCommentToAuthor(
        payload,
        { ...dummyInputs, notifyBotComment: true },
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(result).toEqual("pr_author_slack");
    });

    it("should notify when the PR author's login differs from the mapping key in letter case", async () => {
      const slackMock = { postToSlack: vi.fn() };

      const result = await execCommentToAuthor(
        buildIssueCommentOnPrPayload({ authorLogin: "PR_Author_GitHub" }),
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(result).toEqual("pr_author_slack");
    });

    it("should not notify when the PR author is named like a member of Object.prototype", async () => {
      const slackMock = { postToSlack: vi.fn() };

      const result = await execCommentToAuthor(
        buildIssueCommentOnPrPayload({ authorLogin: "constructor" }),
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify when the PR author is not in the mapping", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({
        authorLogin: "unmapped_github_user",
      });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        {},
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify for an unsupported action (e.g. deleted)", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({ action: "deleted" });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("should not notify when an existing comment is edited (avoid re-notifying)", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({ action: "edited" });

      const result = await execCommentToAuthor(
        payload,
        dummyInputs,
        dummyMapping,
        slackMock,
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it("mentions the users in the comment in the same message, the PR author only once", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const payload = buildIssueCommentOnPrPayload({
        body: "@pr_author_github @other_github please take a look",
      });

      await execCommentToAuthor(
        payload,
        dummyInputs,
        { ...dummyMapping, other_github: "other_slack" },
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@pr_author_slack> <@other_slack> commenter_github commented on /,
      );
    });
  });

  describe("execMentionNotification", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const mapping = {
      "abeyuya-bot": "pr_owner_slack_user",
      github_user: "slack_user_id_1",
    };

    const buildReviewPayload = (overrides: {
      body: string;
      reviewer?: string;
    }) => {
      const payload = structuredClone(prApprovePayload);
      payload.review.body = overrides.body;
      if (overrides.reviewer) {
        payload.sender.login = overrides.reviewer;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return payload as any;
    };

    it("posts a single message for a review that mentions someone else", async () => {
      const slackMock = { postToSlack: vi.fn() };

      await execMentionNotification(
        buildReviewPayload({ body: "LGTM. @github_user please check too" }),
        dummyInputs,
        mapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@pr_owner_slack_user> <@slack_user_id_1> abeyuya approved /,
      );
    });

    const buildPrCommentPayload = ({
      body,
      ...rest
    }: {
      action: string;
      body: string;
      changes?: Record<string, unknown>;
    }): Partial<typeof context.payload> => ({
      ...rest,
      issue: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pull_request: { html_url: "pr_url" } as any,
        user: { login: "abeyuya-bot" },
        title: "pr_title",
        number: 7,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      comment: { id: 1, body, html_url: "comment_url" },
      repository: {
        full_name: "owner/repo-name",
        name: "repo-name",
        owner: { login: "owner" },
      },
      sender: { login: "commenter_github", type: "User" },
    });

    it("posts a single message for a PR comment that mentions someone else", async () => {
      const slackMock = { postToSlack: vi.fn() };

      await execMentionNotification(
        buildPrCommentPayload({
          action: "created",
          body: "@github_user please check too",
        }),
        dummyInputs,
        mapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@pr_owner_slack_user> <@slack_user_id_1> commenter_github commented on /,
      );
    });

    it("mentions only the users added by an edit of a PR comment", async () => {
      const slackMock = { postToSlack: vi.fn() };

      await execMentionNotification(
        buildPrCommentPayload({
          action: "edited",
          body: "@abeyuya-bot @github_user please check",
          changes: { body: { from: "@abeyuya-bot please check" } },
        }),
        dummyInputs,
        mapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@slack_user_id_1> commenter_github mentioned you in /,
      );
    });

    it("falls back to the mention message when the author is not notified", async () => {
      const slackMock = { postToSlack: vi.fn() };

      await execMentionNotification(
        buildReviewPayload({
          body: "@github_user please check",
          reviewer: "abeyuya-bot",
        }),
        dummyInputs,
        mapping,
        slackMock,
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][1]).toMatch(
        /^<@slack_user_id_1> abeyuya-bot mentioned you in /,
      );
    });
  });

  describe("execReviewReminder", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    const buildOctokit = (
      prs: unknown[],
      reviewsByPr: Record<number, unknown[]> = {},
    ) =>
      ({
        paginate: vi.fn(async () => prs),
        rest: {
          pulls: {
            list: vi.fn(),
            listReviews: vi.fn(
              async ({ pull_number }: { pull_number: number }) => ({
                data: reviewsByPr[pull_number] ?? [],
              }),
            ),
          },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any;

    it("posts an aggregated message including mapped and unmapped reviewers", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const octokit = buildOctokit([
        {
          number: 42,
          title: "PR1",
          html_url: "https://example.com/pr/1",
          user: { login: "author_user" },
          draft: false,
          created_at: "2026-05-14T12:00:00Z",
          labels: [{ name: "bug" }],
          requested_reviewers: [{ login: "github_user_1" }, { login: "ghost" }],
          requested_teams: [],
        },
      ]);

      await execReviewReminder(
        dummyInputs,
        { github_user_1: "slack_user_1" },
        slackMock,
        octokit,
        "owner",
        "repo",
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      const call = slackMock.postToSlack.mock.calls[0];
      expect(call[0]).toEqual("dummy_url");
      expect(call[1]).toMatch("<@slack_user_1>");
      expect(call[1]).toMatch("`ghost`");
      expect(call[1]).toMatch("<https://example.com/pr/1|[repo#42] PR1>");
      expect(call[1]).toMatch("(author_user)");
      expect(call[2]).toMatchObject({
        blocks: expect.any(Array),
      });
      expect(call[2].blocks.length).toBeGreaterThan(0);
    });

    it("resolves reviewers and teams regardless of letter case and lists unmapped names as written", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const octokit = buildOctokit([
        {
          number: 42,
          title: "PR1",
          html_url: "https://example.com/pr/1",
          user: { login: "author_user" },
          draft: false,
          created_at: "2026-05-14T12:00:00Z",
          labels: [],
          requested_reviewers: [
            { login: "GitHub_User_1" },
            { login: "constructor" },
          ],
          requested_teams: [{ name: "Team-One" }],
        },
      ]);

      await execReviewReminder(
        dummyInputs,
        { github_user_1: "slack_user_1", "team-one": "slack_usergroup_1" },
        slackMock,
        octokit,
        "owner",
        "repo",
      );

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      const text = slackMock.postToSlack.mock.calls[0][1];
      expect(text).toMatch("<@slack_user_1>");
      expect(text).toMatch("<!subteam^slack_usergroup_1>");
      expect(text).toMatch("`constructor`");
      expect(text).not.toMatch("native code");
    });

    it("does not post when there are no pending reviews", async () => {
      const slackMock = { postToSlack: vi.fn() };
      const octokit = buildOctokit([
        {
          number: 9,
          title: "PR without reviewers",
          html_url: "https://example.com/pr/9",
          draft: false,
          created_at: "2026-05-17T12:00:00Z",
          labels: [],
          requested_reviewers: [],
          requested_teams: [],
        },
      ]);

      await execReviewReminder(
        dummyInputs,
        {},
        slackMock,
        octokit,
        "owner",
        "repo",
      );

      expect(slackMock.postToSlack).not.toHaveBeenCalled();
    });
  });

  describe("execPostError", () => {
    const dummyInputs: AllInputs = {
      repoToken: "",
      configurationPath: "",
      slackWebhookUrl: "dummy_url",
      iconUrl: "",
      botName: "",
    };

    beforeEach(() => {
      vi.mocked(warning).mockClear();
    });

    it("posts the error message to Slack when postToSlack succeeds", async () => {
      const slackMock = {
        postToSlack: vi.fn().mockResolvedValue("ok"),
      };

      await execPostError(new Error("boom"), dummyInputs, slackMock);

      expect(slackMock.postToSlack).toHaveBeenCalledTimes(1);
      expect(slackMock.postToSlack.mock.calls[0][0]).toEqual("dummy_url");
    });

    it("does not throw and logs a warning when postToSlack rejects", async () => {
      const slackMock = {
        postToSlack: vi.fn().mockRejectedValue(new Error("slack down")),
      };

      await expect(
        execPostError(new Error("boom"), dummyInputs, slackMock),
      ).resolves.toBeUndefined();

      const failureWarnings = vi
        .mocked(warning)
        .mock.calls.filter(
          (args) =>
            typeof args[0] === "string" &&
            args[0].includes("Failed to post error to Slack"),
        );
      expect(failureWarnings.length).toBeGreaterThanOrEqual(1);
      expect(failureWarnings[0][0]).toMatch("slack down");
    });
  });
});
