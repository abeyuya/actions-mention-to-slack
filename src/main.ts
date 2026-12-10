import { debug, getInput, setFailed, warning } from "@actions/core";
import { context, getOctokit } from "@actions/github";

import {
  isSupportedEvent,
  needToSendReviewSubmittedMention,
  pickupInfoFromGithubPayload,
  pickupPreviouslyMentionedUsernames,
  pickupUsername,
  uniq,
} from "./modules/github.js";
import {
  isUrl,
  MappingConfigRepositoryImpl,
  type MappingFile,
} from "./modules/mappingConfig.js";
import {
  buildReviewReminderMessage,
  fetchOpenReviewRequests,
  type ReminderEntry,
} from "./modules/reviewReminder.js";
import {
  fetchReviewRequestBatch,
  reviewerOf,
} from "./modules/reviewRequest.js";
import {
  buildSlackCommentToAuthorMessage,
  buildSlackErrorMessage,
  buildSlackPostMessage,
  buildSlackReviewRequestedMessage,
  buildSlackReviewSubmittedMessage,
  formatSlackMention,
  type SlackPostPayload,
  SlackRepositoryImpl,
} from "./modules/slack.js";

const postSlackPayload = (
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
  webhookUrl: string,
  payload: SlackPostPayload,
  options: { iconUrl?: string; botName?: string },
): Promise<string> =>
  slackClient.postToSlack(webhookUrl, payload.text, {
    iconUrl: options.iconUrl,
    botName: options.botName,
    blocks: payload.blocks,
    attachments: payload.attachments,
  });

export type ActionType = "realtime-alert" | "scheduled-reminder";
export type AllInputs = {
  repoToken: string;
  configurationPath: string;
  slackWebhookUrl: string;
  iconUrl?: string;
  botName?: string;
  runId?: string;
  type?: ActionType;
  notifyBotComment?: boolean;
  ignoredTerms?: string[];
};

export const arrayDiff = <T>(arr1: T[], arr2: T[]) =>
  arr1.filter((i) => arr2.indexOf(i) === -1);

// カンマ区切りの ignored-terms 入力を trim / 空要素除去してパースする
export const parseIgnoredTerms = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

export const convertToSlackUsername = (
  githubUsernames: string[],
  mapping: MappingFile,
): string[] => {
  debug(JSON.stringify({ githubUsernames }, null, 2));

  const slackIds = githubUsernames
    .map((githubUsername) => mapping[githubUsername])
    .filter((slackId) => slackId !== undefined) as string[];

  debug(JSON.stringify({ slackIds }, null, 2));

  return slackIds;
};

const pickupMentionedSlackIds = (
  payload: typeof context.payload,
  body: string | null,
  mapping: MappingFile,
): string[] => {
  const toSlackIds = (githubUsernames: string[]) =>
    uniq(convertToSlackUsername(githubUsernames, mapping));

  // mapping のキーは大文字小文字を区別するため、表記を直した編集で初めて通知先が決まることがある。
  // GitHub の表記ではなく通知先の Slack ID で比べ、その場合も通知する。
  return arrayDiff(
    toSlackIds(pickupUsername(body ?? "")),
    toSlackIds(pickupPreviouslyMentionedUsernames(payload, body ?? "")),
  );
};

// 作者宛ての通知に本文中のメンションも載せ、1 つのイベントで 2 通にならないようにする
const withMentionedSlackIds = (
  authorSlackId: string,
  payload: typeof context.payload,
  body: string | null,
  mapping: MappingFile,
): string[] => [
  authorSlackId,
  ...arrayDiff(pickupMentionedSlackIds(payload, body, mapping), [
    authorSlackId,
  ]),
];

export const execPrReviewRequestedMention = async (
  payload: typeof context.payload,
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
  octokit: ReturnType<typeof getOctokit>,
): Promise<void> => {
  const { requested_reviewer, requested_team } = payload;
  const me = reviewerOf({ requested_reviewer, requested_team });

  if (!me) {
    throw new Error("Can not find review requested user or team.");
  }

  const info = pickupInfoFromGithubPayload(payload);

  // GitHub はレビュアー 1 人ごとに review_requested を発火するため、同時に依頼された
  // 分を 1 通にまとめ、代表の実行だけが通知する。
  const batch = await fetchReviewRequestBatch(
    octokit,
    payload.repository?.owner?.login ?? "",
    info.repoShortName,
    info.number,
    info.senderName,
    me,
    Date.parse(payload.pull_request?.updated_at ?? ""),
  );

  if (!batch.isLeader) {
    debug(
      "finish execPrReviewRequestedMention because another run notifies this batch",
    );
    return;
  }

  const slackMentions = uniq(
    batch.reviewers.flatMap((reviewer) => {
      const slackId = mapping[reviewer.name];
      return slackId ? [formatSlackMention(slackId, reviewer.isTeam)] : [];
    }),
  );

  if (slackMentions.length === 0) {
    debug(
      "finish execPrReviewRequestedMention because no reviewer is listed in mapping",
    );
    return;
  }

  const slackPayload = buildSlackReviewRequestedMessage(
    slackMentions,
    info.url,
    info.repoShortName,
    info.number,
    info.title,
    info.senderName,
  );
  const { slackWebhookUrl, iconUrl, botName } = allInputs;

  await postSlackPayload(slackClient, slackWebhookUrl, slackPayload, {
    iconUrl,
    botName,
  });
};

export const execNormalMention = async (
  payload: typeof context.payload,
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
): Promise<void> => {
  if (!isSupportedEvent(payload)) {
    debug("finish execNormalMention because event is not supported");
    return;
  }

  const info = pickupInfoFromGithubPayload(payload);

  if (info.body === null) {
    debug("finish execNormalMention because info.body === null");
    return;
  }

  const slackIds = pickupMentionedSlackIds(payload, info.body, mapping);

  if (slackIds.length === 0) {
    debug("finish execNormalMention because slackIds.length === 0");
    return;
  }

  const slackPayload = buildSlackPostMessage(
    slackIds,
    info.repoShortName,
    info.number,
    info.title,
    info.url,
    info.body,
    info.senderName,
  );

  const { slackWebhookUrl, iconUrl, botName } = allInputs;

  const result = await postSlackPayload(
    slackClient,
    slackWebhookUrl,
    slackPayload,
    { iconUrl, botName },
  );

  debug(["postToSlack result", JSON.stringify({ result }, null, 2)].join("\n"));
};

export const execReviewSubmittedMention = async (
  payload: typeof context.payload,
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
): Promise<string | null> => {
  if (!needToSendReviewSubmittedMention(payload)) {
    throw new Error("failed to parse payload");
  }

  if (!isSupportedEvent(payload)) {
    debug("finish execReviewSubmittedMention because event is not supported");
    return null;
  }

  const prOwnerGithubUsername = payload.pull_request?.user?.login;

  if (!prOwnerGithubUsername) {
    throw new Error("Can not find pr owner user.");
  }

  const slackIds = convertToSlackUsername([prOwnerGithubUsername], mapping);

  if (slackIds.length === 0) {
    debug("finish execReviewSubmittedMention because slackIds.length === 0");
    return null;
  }

  const info = pickupInfoFromGithubPayload(payload);
  const prOwnerSlackUserId = slackIds[0];
  const reviewer = payload.sender?.login;
  const reviewState = payload.review?.state;

  if (reviewer === prOwnerGithubUsername) {
    debug("skip slack post because the reviewer is the PR author");
    return null;
  }

  const slackPayload = buildSlackReviewSubmittedMessage(
    withMentionedSlackIds(prOwnerSlackUserId, payload, info.body, mapping),
    info.url,
    info.repoShortName,
    info.number,
    info.title,
    reviewer,
    reviewState,
    info.body,
  );
  const { slackWebhookUrl, iconUrl, botName } = allInputs;

  const postSlackResult = await postSlackPayload(
    slackClient,
    slackWebhookUrl,
    slackPayload,
    { iconUrl, botName },
  );

  debug(
    ["postToSlack result", JSON.stringify({ postSlackResult }, null, 2)].join(
      "\n",
    ),
  );

  return prOwnerSlackUserId;
};

export const execCommentToAuthor = async (
  payload: typeof context.payload,
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
): Promise<string | null> => {
  if (!isSupportedEvent(payload)) {
    debug("finish execCommentToAuthor because event is not supported");
    return null;
  }

  // pull_request_review_comment は同時に発火する pull_request_review.submitted
  // (= execReviewSubmittedMention) 側に集約されるため、ここでは扱わない。
  // PR 上の issue_comment (Conversation タブのコメント) のみを対象にする。
  const isIssueCommentOnPr = Boolean(
    payload.issue?.pull_request && payload.comment,
  );

  if (!isIssueCommentOnPr) {
    debug(
      "finish execCommentToAuthor because event is not an issue_comment on a PR",
    );
    return null;
  }

  if (payload.action !== "created") {
    debug(
      "skip execCommentToAuthor because the action is not 'created' (avoid re-notifying on comment edits)",
    );
    return null;
  }

  if (!allInputs.notifyBotComment && payload.sender?.type === "Bot") {
    debug("skip execCommentToAuthor because the sender is a bot");
    return null;
  }

  const prAuthorGithubUsername = payload.issue?.user?.login;

  if (!prAuthorGithubUsername) {
    debug("finish execCommentToAuthor because PR author is not found");
    return null;
  }

  const commenter = payload.sender?.login;
  if (commenter === prAuthorGithubUsername) {
    debug("skip execCommentToAuthor because the commenter is the PR author");
    return null;
  }

  const slackIds = convertToSlackUsername([prAuthorGithubUsername], mapping);
  if (slackIds.length === 0) {
    debug("finish execCommentToAuthor because slackIds.length === 0");
    return null;
  }

  const info = pickupInfoFromGithubPayload(payload);
  const prAuthorSlackUserId = slackIds[0];

  const slackPayload = buildSlackCommentToAuthorMessage(
    withMentionedSlackIds(prAuthorSlackUserId, payload, info.body, mapping),
    info.url,
    info.repoShortName,
    info.number,
    info.title,
    commenter ?? "",
    info.body,
  );

  const { slackWebhookUrl, iconUrl, botName } = allInputs;
  const postSlackResult = await postSlackPayload(
    slackClient,
    slackWebhookUrl,
    slackPayload,
    { iconUrl, botName },
  );

  debug(
    ["postToSlack result", JSON.stringify({ postSlackResult }, null, 2)].join(
      "\n",
    ),
  );

  return prAuthorSlackUserId;
};

export const execMentionNotification = async (
  payload: typeof context.payload,
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
): Promise<void> => {
  const sentToAuthor = needToSendReviewSubmittedMention(payload)
    ? await execReviewSubmittedMention(payload, allInputs, mapping, slackClient)
    : await execCommentToAuthor(payload, allInputs, mapping, slackClient);

  if (sentToAuthor) {
    debug(
      "skip execNormalMention because the author notification mentions them",
    );
    return;
  }

  await execNormalMention(payload, allInputs, mapping, slackClient);
};

export const execReviewReminder = async (
  allInputs: AllInputs,
  mapping: MappingFile,
  slackClient: Pick<typeof SlackRepositoryImpl, "postToSlack">,
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
): Promise<void> => {
  const raw = await fetchOpenReviewRequests(
    octokit,
    owner,
    repo,
    allInputs.ignoredTerms,
  );

  const entries: ReminderEntry[] = raw.map((r) => ({
    ...r,
    slackId: mapping[r.githubName],
  }));

  const payload = buildReviewReminderMessage(entries, owner, repo);
  if (!payload) {
    debug("finish execReviewReminder because no pending reviews");
    return;
  }

  const { slackWebhookUrl, iconUrl, botName } = allInputs;
  await postSlackPayload(slackClient, slackWebhookUrl, payload, {
    iconUrl,
    botName,
  });
};

const buildCurrentJobUrl = (runId: string) => {
  const { owner, repo } = context.repo;
  return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
};

export const execPostError = async (
  error: Error,
  allInputs: AllInputs,
  slackClient: typeof SlackRepositoryImpl,
): Promise<void> => {
  const { runId } = allInputs;
  const currentJobUrl = runId ? buildCurrentJobUrl(runId) : undefined;
  const slackPayload = buildSlackErrorMessage(error, currentJobUrl);

  warning([slackPayload.text, error.stack || error.message].join("\n"));

  const { slackWebhookUrl, iconUrl, botName } = allInputs;

  try {
    await postSlackPayload(slackClient, slackWebhookUrl, slackPayload, {
      iconUrl,
      botName,
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    warning(`Failed to post error to Slack: ${reason}`);
  }
};

const getAllInputs = (): AllInputs => {
  const slackWebhookUrl = getInput("slack-webhook-url", {
    required: true,
  });

  if (!slackWebhookUrl) {
    setFailed("Error! Need to set `slack-webhook-url`.");
  }

  const repoToken = getInput("repo-token", { required: true });
  if (!repoToken) {
    setFailed("Error! Need to set `repo-token`.");
  }

  const iconUrl = getInput("icon-url", { required: false });
  const botName = getInput("bot-name", { required: false });
  const configurationPath = getInput("configuration-path", {
    required: true,
  });
  const runId = getInput("run-id", { required: false });
  const rawType = getInput("type", { required: false });
  const type: ActionType | undefined =
    rawType === "realtime-alert" || rawType === "scheduled-reminder"
      ? rawType
      : undefined;
  const notifyBotComment =
    getInput("notify-bot-comment", { required: false }) === "true";
  const ignoredTerms = parseIgnoredTerms(
    getInput("ignored-terms", { required: false }),
  );

  return {
    repoToken,
    configurationPath,
    slackWebhookUrl,
    iconUrl,
    botName,
    runId,
    type,
    notifyBotComment,
    ignoredTerms,
  };
};

export const main = async (): Promise<void> => {
  debug("start main()");

  const { payload } = context;
  debug(JSON.stringify({ payload }, null, 2));

  const allInputs = getAllInputs();
  debug(JSON.stringify({ allInputs }, null, 2));

  const { repoToken, configurationPath } = allInputs;

  try {
    const mapping = await (async () => {
      if (isUrl(configurationPath)) {
        return MappingConfigRepositoryImpl.loadFromUrl(configurationPath);
      }

      return MappingConfigRepositoryImpl.loadFromGithubPath(
        repoToken,
        context.repo.owner,
        context.repo.repo,
        configurationPath,
        context.sha,
        // context.sha is the short-lived test merge commit only for
        // pull_request* events; elsewhere a 404 is not transient.
        /^refs\/pull\/\d+\/merge$/.test(context.ref),
      );
    })();

    debug(JSON.stringify({ mapping }, null, 2));

    if (allInputs.type === "scheduled-reminder") {
      await execReviewReminder(
        allInputs,
        mapping,
        SlackRepositoryImpl,
        getOctokit(repoToken),
        context.repo.owner,
        context.repo.repo,
      );
      debug("finish execReviewReminder()");
      return;
    }

    if (payload.action === "review_requested") {
      await execPrReviewRequestedMention(
        payload,
        allInputs,
        mapping,
        SlackRepositoryImpl,
        getOctokit(repoToken),
      );
      debug("finish execPrReviewRequestedMention()");
      return;
    }

    await execMentionNotification(
      payload,
      allInputs,
      mapping,
      SlackRepositoryImpl,
    );
    debug("finish execMentionNotification()");
  } catch (error: unknown) {
    await execPostError(error as Error, allInputs, SlackRepositoryImpl);
    warning(JSON.stringify({ payload }, null, 2));
  }
};
