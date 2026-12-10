import { getOctokit } from "@actions/github";
import { load } from "js-yaml";
import { sleep } from "./sleep.js";

// No `g` flag: a global regex keeps lastIndex between test() calls, so the
// same input would alternate between true and false.
const pattern = /^https?:\/\/[-_.!~*'()a-zA-Z0-9;/?:@&=+$,%#]+/;
export const isUrl = (text: string) => pattern.test(text);

// YAML timestamps and binaries are loaded as Date / Uint8Array, which are
// objects but not mappings, so typeof alone is not enough.
const isPlainObject = (value: unknown) =>
  Object.prototype.toString.call(value) === "[object Object]";

const describeYamlValue = (value: unknown) => {
  if (Array.isArray(value)) return "a list";
  if (value instanceof Date) return "a timestamp";
  if (typeof value === "object") return "a non-mapping value";
  return `a ${typeof value}`;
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

    if (!isPlainObject(configObject)) {
      // The file content is intentionally left out: this message is posted to
      // Slack and used as the title of the prefilled issue on this action's
      // public repository.
      throw new Error(
        `Invalid mapping config: expected a YAML mapping of GitHub username to Slack member ID, but got ${describeYamlValue(configObject)}`,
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
