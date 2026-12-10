import { getOctokit } from "@actions/github";
import { vi } from "vitest";

import {
  isUrl,
  lookupSlackId,
  MappingConfigRepositoryImpl,
} from "../../src/modules/mappingConfig.js";

vi.mock("@actions/github", () => ({
  getOctokit: vi.fn(),
}));

const mockGetContent = (getContent: ReturnType<typeof vi.fn>) => {
  vi.mocked(getOctokit).mockReturnValue({
    rest: { repos: { getContent } },
  } as unknown as ReturnType<typeof getOctokit>);
};

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

const contentResponse = (yaml: string) => ({
  data: { content: Buffer.from(yaml).toString("base64") },
});

describe("mappingConfig", () => {
  describe("isUrl", () => {
    it("returns the same answer when called twice with the same input", () => {
      const url = "https://example.com/a.yml";
      const path = ".github/mention-to-slack.yml";

      expect([isUrl(url), isUrl(url)]).toEqual([true, true]);
      expect([isUrl(path), isUrl(path)]).toEqual([false, false]);
    });

    it("false for a path that merely contains a URL", () => {
      expect(isUrl("configs/https://example.com/a.yml")).toEqual(false);
    });

    it("true https://github.com/abeyuya/actions-mention-to-slack", () => {
      const result = isUrl(
        "https://github.com/abeyuya/actions-mention-to-slack",
      );
      expect(result).toEqual(true);
    });

    it("false ./actions-mention-to-slack/test.yml", () => {
      const result = isUrl("./actions-mention-to-slack/test.yml");
      expect(result).toEqual(false);
    });
  });

  describe("lookupSlackId", () => {
    const mapping = MappingConfigRepositoryImpl.loadYaml(
      [
        'alice: "U_ALICE"',
        'Org/Team-Slug: "S_TEAM"',
        'Backend Team: "S_BACKEND"',
        'bob: "U_BOB_LOWER"',
        'Bob: "U_BOB_UPPER"',
        "numeric: 12345",
        "empty:",
        'blank: ""',
      ].join("\n"),
    );

    it.each([
      ["alice", "U_ALICE"],
      ["Alice", "U_ALICE"],
      ["ALICE", "U_ALICE"],
      ["org/team-slug", "S_TEAM"],
      ["ORG/Team-Slug", "S_TEAM"],
      ["backend team", "S_BACKEND"],
    ])("resolves %s regardless of letter case", (githubName, expected) => {
      expect(lookupSlackId(mapping, githubName)).toEqual(expected);
    });

    it("prefers the key written in the same letter case", () => {
      expect(lookupSlackId(mapping, "bob")).toEqual("U_BOB_LOWER");
      expect(lookupSlackId(mapping, "Bob")).toEqual("U_BOB_UPPER");
      expect(lookupSlackId(mapping, "BOB")).toEqual("U_BOB_LOWER");
    });

    it.each([
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
    ])("does not resolve %s inherited from Object.prototype", (githubName) => {
      expect(lookupSlackId(mapping, githubName)).toBeUndefined();
    });

    it("resolves a key named like an Object.prototype member when the file lists it", () => {
      const listed = MappingConfigRepositoryImpl.loadYaml(
        ['constructor: "U_CONSTRUCTOR"', '__proto__: "U_PROTO"'].join("\n"),
      );

      expect(lookupSlackId(listed, "constructor")).toEqual("U_CONSTRUCTOR");
      expect(lookupSlackId(listed, "__proto__")).toEqual("U_PROTO");
      expect(lookupSlackId(listed, "toString")).toBeUndefined();
    });

    it.each([
      "numeric",
      "empty",
      "blank",
      "not_listed",
    ])("returns undefined for %s, which has no usable string value", (githubName) => {
      expect(lookupSlackId(mapping, githubName)).toBeUndefined();
    });
  });

  describe("MappingConfigRepositoryImpl", () => {
    describe("loadFromUrl", () => {
      const originalFetch = globalThis.fetch;
      afterEach(() => {
        globalThis.fetch = originalFetch;
      });

      it("should return yaml", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce({
          ok: true,
          text: () => Promise.resolve('github_user_id: "XXXXXXX"'),
        } as Response);
        globalThis.fetch = fetchMock;

        const result = await MappingConfigRepositoryImpl.loadFromUrl(
          "https://example.com",
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect({ github_user_id: "XXXXXXX" }).toEqual(result);
      });
    });

    describe("loadYaml", () => {
      it.each([
        ["an empty file", ""],
        ["a whitespace-only file", " \n\n"],
        ["a comments-only file", '# alice: "U_ALICE"\n# bob: "U_BOB"\n'],
        ["~", "~"],
        ["null", "null"],
        ["a document marker only", "---\n"],
      ])("loads %s as an empty mapping", (_, data) => {
        const mapping = MappingConfigRepositoryImpl.loadYaml(data);

        expect(mapping).toEqual({});
        expect(mapping.alice).toBeUndefined();
      });

      it.each([
        ["a string", "just a sentence"],
        ["a number", "42"],
        ["a boolean", "true"],
        ["a list", '- alice: "U_ALICE"\n- bob: "U_BOB"\n'],
        ["a timestamp", "2020-01-01"],
        ["a non-mapping value", "!!binary aGVsbG8="],
      ])("rejects %s document", (kind, data) => {
        expect(() => MappingConfigRepositoryImpl.loadYaml(data)).toThrow(
          `Invalid mapping config: expected a YAML mapping of GitHub username to Slack member ID, but got ${kind}`,
        );
      });

      it("does not put the file content in the error message", () => {
        const loadSecret = () =>
          MappingConfigRepositoryImpl.loadYaml("secret sentence");

        expect(loadSecret).toThrow(/^Invalid mapping config/);
        expect(loadSecret).not.toThrow(/secret sentence/);
      });
    });

    describe("loadFromGithubPath", () => {
      const load = (retryOnNotFound = true) =>
        MappingConfigRepositoryImpl.loadFromGithubPath(
          "token",
          "owner",
          "repo",
          ".github/mention-to-slack.yml",
          "abc123",
          retryOnNotFound,
        );

      beforeEach(() => {
        vi.mocked(getOctokit).mockReset();
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should return yaml", async () => {
        const getContent = vi
          .fn()
          .mockResolvedValueOnce(contentResponse('github_user_id: "XXXXXXX"'));
        mockGetContent(getContent);

        const result = await load();

        expect(getContent).toHaveBeenCalledWith({
          owner: "owner",
          repo: "repo",
          path: ".github/mention-to-slack.yml",
          ref: "abc123",
        });
        expect(result).toEqual({ github_user_id: "XXXXXXX" });
      });

      it("should retry on 404 and return yaml once it becomes available", async () => {
        const getContent = vi
          .fn()
          .mockRejectedValueOnce(httpError(404, "Not Found"))
          .mockRejectedValueOnce(httpError(404, "Not Found"))
          .mockResolvedValueOnce(contentResponse('github_user_id: "XXXXXXX"'));
        mockGetContent(getContent);

        const promise = load();
        await vi.advanceTimersByTimeAsync(999);
        expect(getContent).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(getContent).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);

        expect(getContent).toHaveBeenCalledTimes(3);
        expect(await promise).toEqual({ github_user_id: "XXXXXXX" });
      });

      it("should throw with path and ref after exhausting retries on 404", async () => {
        const getContent = vi
          .fn()
          .mockRejectedValue(httpError(404, "Not Found"));
        mockGetContent(getContent);

        const assertion = expect(load()).rejects.toMatchObject({
          message:
            'Failed to load configuration file ".github/mention-to-slack.yml" at ref abc123: [404] Not Found',
          cause: expect.objectContaining({ status: 404 }),
        });
        await vi.advanceTimersByTimeAsync(1000 + 2000 + 3000);
        await assertion;
        expect(getContent).toHaveBeenCalledTimes(4);
      });

      it("should not retry on non-404 errors", async () => {
        const getContent = vi
          .fn()
          .mockRejectedValue(httpError(403, "Forbidden"));
        mockGetContent(getContent);

        await expect(load()).rejects.toThrow(
          'Failed to load configuration file ".github/mention-to-slack.yml" at ref abc123: [403] Forbidden',
        );
        expect(getContent).toHaveBeenCalledTimes(1);
      });

      it("should not retry on 404 when retryOnNotFound is false", async () => {
        const getContent = vi
          .fn()
          .mockRejectedValue(httpError(404, "Not Found"));
        mockGetContent(getContent);

        await expect(load(false)).rejects.toThrow(
          'Failed to load configuration file ".github/mention-to-slack.yml" at ref abc123: [404] Not Found',
        );
        expect(getContent).toHaveBeenCalledTimes(1);
      });

      it("should throw instead of loading an empty mapping when the file is over 1 MB", async () => {
        const getContent = vi
          .fn()
          .mockResolvedValue({ data: { content: "", encoding: "none" } });
        mockGetContent(getContent);

        await expect(load()).rejects.toThrow(
          'Failed to load configuration file ".github/mention-to-slack.yml" at ref abc123: The file is too large for the GitHub contents API (over 1 MB)',
        );
      });

      it("should include the path when the path is not a file", async () => {
        const getContent = vi.fn().mockResolvedValue({ data: [] });
        mockGetContent(getContent);

        await expect(load()).rejects.toThrow(
          'Failed to load configuration file ".github/mention-to-slack.yml" at ref abc123: Unexpected response: the path is not a file',
        );
        expect(getContent).toHaveBeenCalledTimes(1);
      });
    });
  });
});
