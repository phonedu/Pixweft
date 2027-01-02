// Sync module limits and switches .
//
// The module is opt-in: with no credentials configured it is a no-op.
// The settings dialog writes credentials; without them nothing is pushed.

export const SYNC_ENABLED = true;
export const SYNC_PROVIDER = 'gitee';
export const SYNC_API_BASE = 'https://gitee.com/api/v5';
export const SYNC_GITHUB_API_BASE = 'https://api.github.com';
export const SYNC_REMOTE_DIR = 'projects';
export const SYNC_NOTES_DIR = 'notes';
export const SYNC_NOTES_WEBDAV_DIR = '_notes';
export const SYNC_LIBRARY_META_FILE = 'library.json';
export const SYNC_LIBRARY_META_MAX_BYTES = 256 * 1024;

// 2 MiB PUT and GET both succeed on Gitee and GitHub; the GitHub backend
// was checked against a real private repository.
// Larger projects must fail closed with a readable message.
export const SYNC_MAX_BYTES = 2 * 1024 * 1024;
// Note documents are capped at 256 KiB by the note contract; keeping the
// transport cap equal makes an oversized remote fail closed before import.
export const SYNC_NOTES_MAX_BYTES = 256 * 1024;
// Content-addressed note assets live under <notesDir>/assets/<sha256>.<ext>.
export const SYNC_NOTES_ASSET_MAX_BYTES = 1024 * 1024;

export const SYNC_TIMEOUT_MS = 15000;
export const SYNC_PUSH_DEBOUNCE_MS = 3000;
export const SYNC_PUSH_MIN_INTERVAL_MS = 30000;
export const SYNC_MAX_CONFLICT_COPIES = 3;

export const SYNC_CRED_KEY = 'pixeltool:sync:cred';
export const SYNC_STATE_KEY = 'pixeltool:sync:state';
export const SYNC_V2_STATE_KEY = 'pixeltool:sync:v2:state';
export const SYNC_V2_SECRETS_KEY = 'pixeltool:sync:v2:secrets';
export const SYNC_STATE_VERSION = 2;
