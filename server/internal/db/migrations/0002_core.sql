-- +goose Up
CREATE TABLE account (
    id            smallint PRIMARY KEY CHECK (id = 1),
    password_hash text NOT NULL,
    updated_at    timestamptz NOT NULL
);
CREATE TABLE web_session (
    id         text PRIMARY KEY,
    token_hash bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE TABLE enroll_code (
    id         text PRIMARY KEY,
    code_hash  bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    revoked_at timestamptz
);
CREATE TABLE machine (
    id               text PRIMARY KEY,
    name             text NOT NULL,
    credential_hash  bytea NOT NULL,
    edge_version     text,
    protocol_version integer,
    os               jsonb,
    agents           jsonb NOT NULL DEFAULT '[]',
    created_at       timestamptz NOT NULL,
    last_seen_at     timestamptz
);
CREATE TABLE project (
    id         text PRIMARY KEY,
    machine_id text NOT NULL REFERENCES machine ON DELETE CASCADE,
    path       text NOT NULL,
    name       text NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX project_path ON project (machine_id, md5(path));
CREATE TABLE session (
    id                text PRIMARY KEY,
    project_id        text NOT NULL REFERENCES project ON DELETE CASCADE,
    agent             text NOT NULL,
    title             text,
    title_by_user     boolean NOT NULL DEFAULT false,
    chosen_options    jsonb NOT NULL,
    options           jsonb,
    native_session_id text,
    last_seq          bigint NOT NULL DEFAULT 0,  -- the largest seq that was handled, whether the record is stored or not
    created_at        timestamptz NOT NULL,
    updated_at        timestamptz NOT NULL,
    removed_at        timestamptz                 -- set as soon as it is removed, which takes a while for the rest of its data
);
CREATE INDEX session_by_project ON session (project_id, updated_at DESC);
CREATE TABLE turn (
    id         text PRIMARY KEY,
    session_id text NOT NULL REFERENCES session ON DELETE CASCADE,
    number     integer NOT NULL,
    status     text NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'completed', 'cancelled', 'failed', 'interrupted')),
    started_at timestamptz NOT NULL,
    ended_at   timestamptz,
    usage      jsonb,
    UNIQUE (session_id, number)
);
-- At most one unfinished turn per session: of two prompts sent at the same time,
-- only one succeeds.
CREATE UNIQUE INDEX turn_active ON turn (session_id) WHERE ended_at IS NULL;
CREATE TABLE record (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id text NOT NULL REFERENCES session ON DELETE CASCADE,
    turn_id    text NOT NULL REFERENCES turn ON DELETE CASCADE,
    seq        bigint,          -- given by the edge program; NULL for records written by the center
    native_id  text,
    kind       text NOT NULL,   -- a kind of DurableRecord in the protocol, or user_message
    body       jsonb NOT NULL,
    body_size  integer NOT NULL,
    at         timestamptz NOT NULL,
    UNIQUE (session_id, seq)
);
CREATE INDEX record_by_session ON record (session_id, id);
CREATE INDEX record_by_turn ON record (turn_id);
CREATE UNIQUE INDEX record_native ON record (session_id, md5(native_id)) WHERE native_id IS NOT NULL;
CREATE UNIQUE INDEX record_turn_end ON record (turn_id) WHERE kind = 'turn_end';
CREATE TABLE approval (
    record_id         bigint PRIMARY KEY REFERENCES record ON DELETE CASCADE,
    session_id        text NOT NULL REFERENCES session ON DELETE CASCADE,
    turn_id           text NOT NULL REFERENCES turn ON DELETE CASCADE,
    approval_id       text NOT NULL,
    status            text NOT NULL CHECK (status IN ('pending', 'answered', 'expired')),
    option_id         text,
    answer_command_id text,     -- the command that is answering it
    resolved_at       timestamptz
);
CREATE UNIQUE INDEX approval_in_session ON approval (session_id, md5(approval_id));
CREATE INDEX approval_by_turn ON approval (turn_id);
CREATE TABLE command (
    id          text PRIMARY KEY,
    machine_id  text NOT NULL REFERENCES machine ON DELETE CASCADE,
    session_id  text REFERENCES session ON DELETE CASCADE,
    kind        text NOT NULL,
    params      jsonb NOT NULL,
    status      text NOT NULL CHECK (status IN ('pending', 'sent', 'unknown', 'done', 'failed', 'undelivered')),
    result      jsonb,
    error       jsonb,
    created_at  timestamptz NOT NULL,
    deadline_at timestamptz NOT NULL,
    finished_at timestamptz
);
CREATE INDEX command_open ON command (machine_id) WHERE finished_at IS NULL;
CREATE INDEX command_by_session ON command (session_id);
CREATE TABLE idempotency_key (
    key          text PRIMARY KEY,
    request_hash bytea NOT NULL,
    created_at   timestamptz NOT NULL,
    status       integer,       -- NULL until the first request has been answered
    body         bytea,
    session_id   text REFERENCES session ON DELETE CASCADE  -- the one that the request is about, whose title can be in the body
);
CREATE INDEX idempotency_key_by_session ON idempotency_key (session_id);
CREATE TABLE session_tombstone (
    session_id text PRIMARY KEY,
    machine_id text NOT NULL REFERENCES machine ON DELETE CASCADE,
    created_at timestamptz NOT NULL
);
