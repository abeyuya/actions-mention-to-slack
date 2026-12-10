import { getOctokit } from "@actions/github";
import { load } from "js-yaml";
import { sleep } from "./sleep.js";

const pattern = /https?:\/\/[-_.!~*'()a-zA-Z0-9;/?:@&=+$,%#]+/g;
export const isUrl = (text: string) => pattern.test(text);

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

export const lookupSlackId = (
  mapping: MappingFile,
  githubName: string,
): string | undefined => {
  const target = githubName.toLowerCase();
  let caseInsensitiveHit: string | undefined;

  // Object.entries is used instead of mapping[githubName] because the mapping
  // is a plain object: "constructor" or "__proto__" would hit Object.prototype.
  for (const [key, value] of Object.entries(mapping)) {
    if (typeof value !== "string") continue;
    // An exact key wins so that a file listing both "alice" and "Alice"
    // resolves each of them as written.
    if (key === githubName) return value;
    // GitHub logins and team slugs are case-insensitive.
    if (caseInsensitiveHit === undefined && key.toLowerCase() === target) {
      caseInsensitiveHit = value;
    }
  }

  return caseInsensitiveHit;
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

  loadYaml: (data: string) => {
    const configObject = load(data);

    if (configObject === undefined) {
      throw new Error(
        ["failed to load yaml", JSON.stringify({ data }, null, 2)].join("\n"),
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
