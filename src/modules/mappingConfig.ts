import { getOctokit } from "@actions/github";
import { load } from "js-yaml";
import { sleep } from "./sleep.js";

// Must not be global: test() on a global regex resumes from lastIndex, so the
// same input would alternate between true and false.
const pattern = /^https?:\/\/[-_.!~*'()a-zA-Z0-9;/?:@&=+$,%#]+/;
export const isUrl = (text: string) => pattern.test(text);

// YAML timestamps and binaries are loaded as Date / Uint8Array, so
// typeof "object" alone does not mean a mapping.
const describeNonMapping = (value: unknown) => {
  if (Array.isArray(value)) return "a list";
  if (value instanceof Date) return "a timestamp";
  if (typeof value !== "object") return `a ${typeof value}`;
  return Object.prototype.toString.call(value) === "[object Object]"
    ? undefined
    : "a non-mapping value";
};

const NOT_FOUND_RETRY_DELAYS_MS = [1000, 2000, 3000];

const getStatus = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "status" in e &&
  typeof e.status === "number"
    ? e.status
    : undefined;

const isNotFoundError = (e: unknown) => getStatus(e) === 404;

const wrapError = (context: string, e: unknown) => {
  const status = getStatus(e);
  const reason = e instanceof Error ? e.message : String(e);
  return Object.assign(
    new Error(
      `${context}: ${status === undefined ? "" : `[${status}] `}${reason}`,
    ),
    { cause: e },
  );
};

export type MappingFile = {
  [githugUsername: string]: string | undefined;
};

// GitHub treats logins case-insensitively, so the keys are matched the same way.
export const lookupSlackId = (
  mapping: MappingFile,
  githubName: string,
): string | undefined => {
  // Object.entries is used instead of mapping[githubName] because the mapping
  // is a plain object: "constructor" or "__proto__" would hit Object.prototype.
  const entries = Object.entries(mapping).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1] !== "",
  );
  const target = githubName.toLowerCase();

  // An exact key wins so that a file listing both "alice" and "Alice"
  // resolves each of them as written.
  const hit =
    entries.find(([key]) => key === githubName) ??
    entries.find(([key]) => key.toLowerCase() === target);

  return hit?.[1];
};

export const MappingConfigRepositoryImpl = {
  downloadFromUrl: async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(
        `Failed to download mapping config: ${response.status} ${response.statusText}`,
      );
    }
    return response.text();
  },

  loadYaml: (data: string): MappingFile => {
    const configObject = load(data);

    // js-yaml returns undefined for a zero-byte file and null for a file with
    // only whitespace, comments or `~`. All of them mean "nobody is mapped".
    if (configObject === undefined || configObject === null) {
      return {};
    }

    const nonMapping = describeNonMapping(configObject);
    if (nonMapping !== undefined) {
      // The file content is intentionally left out: this message is posted to
      // Slack and used as the title of the prefilled issue on this action's
      // public repository.
      throw new Error(
        `Invalid mapping config: expected a YAML mapping of GitHub username to Slack member ID, but got ${nonMapping}`,
      );
    }

    return configObject as MappingFile;
  },

  loadFromUrl: async (url: string) => {
    const data = await MappingConfigRepositoryImpl.downloadFromUrl(url);
    return MappingConfigRepositoryImpl.loadYaml(data);
  },

  loadFromGithubPath: async (
    repoToken: string,
    owner: string,
    repo: string,
    configurationPath: string,
    sha: string,
    retryOnNotFound: boolean,
  ) => {
    const githubClient = getOctokit(repoToken);

    const fetchContent = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await githubClient.rest.repos.getContent({
            owner,
            repo,
            path: configurationPath,
            ref: sha,
          });
        } catch (e) {
          // Right after the PR head moves, the freshly recreated
          // refs/pull/N/merge commit may not be readable yet and the API
          // briefly returns 404. Retry a few times before giving up.
          const delay = NOT_FOUND_RETRY_DELAYS_MS[attempt];
          if (!retryOnNotFound || !isNotFoundError(e) || delay === undefined) {
            throw e;
          }
          await sleep(delay);
        }
      }
    };

    let content: string;
    try {
      const response = await fetchContent();
      if (!("content" in response.data)) {
        throw new Error("Unexpected response: the path is not a file");
      }
      // Over 1 MB the contents API answers with an empty content and encoding
      // "none", which would otherwise be read as an empty mapping.
      if (response.data.encoding === "none") {
        throw new Error(
          "The file is too large for the GitHub contents API (over 1 MB)",
        );
      }
      content = response.data.content;
    } catch (e) {
      // owner/repo is intentionally left out: this message is used as the
      // title of the prefilled issue on this action's public repository.
      throw wrapError(
        `Failed to load configuration file "${configurationPath}" at ref ${sha}`,
        e,
      );
    }

    const data = Buffer.from(content, "base64").toString();
    return MappingConfigRepositoryImpl.loadYaml(data);
  },
};
