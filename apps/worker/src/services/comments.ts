export {
  MAX_LIST_COMMENTS_LIMIT,
  listComments,
  replaceComments
} from "./comments/legacy.js";

export {
  MAX_MULTI_SOURCE_MERGE_ROWS,
  MAX_ROOT_COMMENT_OFFSET,
  type ChildCommentRecord,
  type PreviewReply,
  type RootCommentRow
} from "./comments/shared.js";

export { replaceCommentsByRoot } from "./comments/write-main.js";

export {
  compareRootComments,
  decodeRootCommentCursor,
  encodeRootCommentCursor,
  getChildComments,
  getChildCommentsDetailed,
  hasIncompleteLiveRoot,
  hasOffloadedComments,
  listRootComments,
  listRootCommentsPage,
  probeIncompleteLiveRoot,
  type IncompleteLiveRootProbeResult,
  type RootCommentCursor
} from "./comments/read.js";
