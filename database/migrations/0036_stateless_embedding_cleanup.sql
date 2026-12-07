-- Clean up embedding chunks that were written under the old stateless
-- sentinel conversation_id = 0. Before this fix, `infer_chat` decoded
-- attachments but never indexed them, and (had it) used 0, which would have
-- collided every stateless conversation together. New stateless chunks are
-- keyed by a stable per-conversation FNV-1a hash of the client UUID, so any
-- rows under conversation_id = 0 are stale/orphaned and must be removed to
-- avoid cross-conversation leakage.

DELETE FROM embedding_chunks WHERE conversation_id = 0;