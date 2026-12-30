-- +goose Up
-- All old turns, including ones reconstructed from an old queue, start in
-- legacy mode. A missing location is independent of a missing history event.
ALTER TABLE session ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0);
ALTER TABLE turn
    ADD COLUMN tool_mode text NOT NULL DEFAULT 'legacy' CHECK (tool_mode IN ('legacy','pending','enabled')),
    ADD COLUMN tool_incomplete boolean NOT NULL DEFAULT false,
    ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    ADD UNIQUE (session_id, id);
ALTER TABLE record
    ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    ADD FOREIGN KEY (session_id, turn_id) REFERENCES turn (session_id, id) ON DELETE CASCADE,
    ADD UNIQUE (id, session_id, turn_id);
CREATE INDEX turn_changes ON turn (session_id, revision, id);
CREATE INDEX record_changes ON record (session_id, revision, id);

-- Even a refusal or a verified duplicate without its own record needs a
-- receipt. Such a receipt need not have a turn. Never keep another body here.
CREATE TABLE record_receipt (
    session_id   text NOT NULL REFERENCES session ON DELETE CASCADE,
    seq          bigint NOT NULL CHECK (seq > 0),
    turn_id      text NOT NULL,
    kind         text NOT NULL,
    event_id     text CHECK (event_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
    rejection    text CHECK (rejection IN ('invalid_record','record_too_large','approval_unavailable')),
    gap_before boolean NOT NULL DEFAULT false,
    tracking_enabled boolean NOT NULL DEFAULT false CHECK (NOT tracking_enabled OR
        (kind = 'tool_tracking' AND event_id IS NOT NULL AND rejection IS NULL)),
    rejected_parent bytea CHECK (rejected_parent IS NULL OR
        (kind IN ('tool_call', 'approval_requested') AND rejection IS NOT NULL AND octet_length(rejected_parent) = 32)),
    PRIMARY KEY (session_id, seq),
    UNIQUE (session_id, event_id)
);

CREATE INDEX receipt_rejected_parents ON record_receipt (session_id, turn_id, kind, rejected_parent)
    WHERE rejected_parent IS NOT NULL;
CREATE INDEX receipt_tracking_start ON record_receipt (session_id, turn_id) WHERE tracking_enabled;
CREATE INDEX receipt_prefix_gaps ON record_receipt (session_id) WHERE gap_before;

-- A call can be pending before the driver can locate any native turn. Create
-- the scope with just its id then. A confirmed reference must also match one
-- of the native turns in that scope, on the same thread.
CREATE TABLE tool_scope (
    session_id text NOT NULL,
    turn_id    text NOT NULL,
    scope_id   text NOT NULL CHECK (scope_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    thread_id  text CHECK (thread_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    PRIMARY KEY (session_id, turn_id, scope_id),
    UNIQUE (session_id, turn_id, scope_id, thread_id),
    FOREIGN KEY (session_id, turn_id) REFERENCES turn (session_id, id) ON DELETE CASCADE
);
CREATE TABLE tool_scope_turn (
    session_id     text NOT NULL,
    turn_id        text NOT NULL,
    scope_id       text NOT NULL,
    thread_id      text NOT NULL,
    native_turn_id text NOT NULL CHECK (native_turn_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    PRIMARY KEY (session_id, turn_id, scope_id, thread_id, native_turn_id),
    FOREIGN KEY (session_id, turn_id, scope_id, thread_id)
        REFERENCES tool_scope (session_id, turn_id, scope_id, thread_id) ON DELETE CASCADE
);

-- The first member fixes the position permanently. NULL denotes the first
-- segment. An approval and the call it belongs to may be in different ones.
CREATE TABLE tool_segment (
    segment_id          bigint PRIMARY KEY,
    session_id          text NOT NULL,
    turn_id             text NOT NULL,
    after_record_id     bigint CHECK (after_record_id < segment_id),
    closed_at_record_id bigint CHECK (closed_at_record_id > segment_id),
    calls               integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
    pending             integer NOT NULL DEFAULT 0 CHECK (pending >= 0),
    running             integer NOT NULL DEFAULT 0 CHECK (running >= 0),
    failed              integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
    cancelled           integer NOT NULL DEFAULT 0 CHECK (cancelled >= 0),
    unknown             integer NOT NULL DEFAULT 0 CHECK (unknown >= 0),
    approvals           integer NOT NULL DEFAULT 0 CHECK (approvals >= 0),
    awaiting            integer NOT NULL DEFAULT 0 CHECK (awaiting >= 0),
    approved            integer NOT NULL DEFAULT 0 CHECK (approved >= 0),
    rejected            integer NOT NULL DEFAULT 0 CHECK (rejected >= 0),
    expired             integer NOT NULL DEFAULT 0 CHECK (expired >= 0),
    revision            bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    UNIQUE (segment_id, session_id, turn_id),
    UNIQUE NULLS NOT DISTINCT (turn_id, after_record_id),
    FOREIGN KEY (segment_id, session_id, turn_id) REFERENCES record (id, session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (after_record_id, session_id, turn_id) REFERENCES record (id, session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (closed_at_record_id, session_id, turn_id) REFERENCES record (id, session_id, turn_id) ON DELETE CASCADE
);
CREATE INDEX tool_segment_order ON tool_segment (session_id, segment_id);
CREATE INDEX tool_segment_changes ON tool_segment (session_id, revision, segment_id);
CREATE INDEX tool_segment_closing ON tool_segment (closed_at_record_id);

CREATE TABLE tool_call (
    record_id       bigint PRIMARY KEY,
    session_id      text NOT NULL,
    turn_id         text NOT NULL,
    segment_id      bigint NOT NULL,
    call_key        text NOT NULL UNIQUE CHECK (call_key ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    action          text NOT NULL CHECK (action IN ('read_file','change_file','run_command','run_test',
                        'git_status','search','external','delegate','wait','other')),
    status          text NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled','unknown')),
    path            text CHECK (octet_length(path) BETWEEN 1 AND 512),
    file_count      bigint CHECK (file_count BETWEEN 1 AND 9007199254740991),
    runtime         text NOT NULL DEFAULT 'unknown' CHECK (runtime IN ('unknown','unsupported','input','output','input_output','changes','result')),
    history         text NOT NULL DEFAULT 'unknown' CHECK (history IN ('unknown','unsupported','input','output','input_output','changes','result')),
    driver          text CHECK (driver = 'codex'),
    format          integer CHECK (format = 1),
    binding_version bigint CHECK (binding_version BETWEEN 1 AND 9007199254740991),
    scope_id        text,
    ref_state       text CHECK (ref_state IN ('pending','confirmed','unavailable','conflict')),
    thread_id       text CHECK (thread_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    native_turn_id  text CHECK (native_turn_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    item_id         text CHECK (item_id ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    item_type       text CHECK (item_type IN ('commandExecution','fileChange','mcpToolCall')),
    last_seq        bigint NOT NULL CHECK (last_seq > 0),
    revision        bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    CHECK (num_nonnulls(path,file_count) = 0 OR
           (action IN ('read_file','change_file') AND num_nonnulls(path,file_count) = 1)),
    CHECK (num_nonnulls(driver,format,binding_version,scope_id,ref_state) IN (0,5)),
    CHECK (ref_state IS NOT NULL OR num_nonnulls(thread_id,native_turn_id,item_id,item_type) = 0),
    CHECK (ref_state <> 'confirmed' OR num_nulls(thread_id,native_turn_id,item_id,item_type) = 0),
    UNIQUE (call_key, session_id, turn_id),
    FOREIGN KEY (record_id, session_id, turn_id) REFERENCES record (id, session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (segment_id, session_id, turn_id) REFERENCES tool_segment (segment_id, session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, turn_id, scope_id) REFERENCES tool_scope (session_id, turn_id, scope_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, turn_id, scope_id, thread_id, native_turn_id)
        REFERENCES tool_scope_turn (session_id, turn_id, scope_id, thread_id, native_turn_id) ON DELETE CASCADE
);
CREATE INDEX tool_call_members ON tool_call (segment_id, record_id);
CREATE INDEX tool_call_scope ON tool_call (session_id, turn_id, scope_id, thread_id, native_turn_id);
CREATE INDEX tool_call_changes ON tool_call (session_id, revision, record_id);

ALTER TABLE approval
    ADD COLUMN segment_id bigint,
    ADD COLUMN call_key text,
    ADD COLUMN pending_call_key text CHECK (pending_call_key ~ '^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$'),
    ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    ADD CHECK (num_nonnulls(call_key, pending_call_key) <= 1),
    ADD FOREIGN KEY (record_id, session_id, turn_id) REFERENCES record (id, session_id, turn_id) ON DELETE CASCADE,
    ADD FOREIGN KEY (segment_id, session_id, turn_id) REFERENCES tool_segment (segment_id, session_id, turn_id) ON DELETE CASCADE,
    ADD FOREIGN KEY (call_key, session_id, turn_id) REFERENCES tool_call (call_key, session_id, turn_id) ON DELETE CASCADE;
CREATE INDEX approval_members ON approval (segment_id, record_id);
CREATE INDEX approval_calls ON approval (call_key);
CREATE INDEX approval_waiting ON approval (session_id, record_id) WHERE status = 'pending';
CREATE INDEX approval_changes ON approval (session_id, revision, record_id);
