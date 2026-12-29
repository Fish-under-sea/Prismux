export {
  formatIfMatchHeader,
  normalizeEtag,
  SyncHttpError,
  type ChannelRuntimeOptions,
  type GitHubAccessProbeResult,
  type GitHubCommitSummary,
  type GitHubDiffFile,
  type GitHubDiffPreview,
  type GitHubRollbackResult,
  type RemoteDownloadResult,
  type RemoteHeadResult,
  type WebDavEntry,
} from "./channels/channelShared.js";
export { GitHubSyncChannel } from "./channels/githubChannel.js";
export { S3SyncChannel } from "./channels/s3Channel.js";
export { signS3Request, type S3SignedHeadersResult } from "./channels/s3SigV4.js";
export { WebDavSyncChannel } from "./channels/webdavChannel.js";
