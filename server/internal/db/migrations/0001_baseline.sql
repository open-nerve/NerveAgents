-- +goose Up
CREATE TABLE schema_info (
    key   text PRIMARY KEY,
    value text NOT NULL
);

INSERT INTO schema_info (key, value) VALUES ('product', 'nerveagents');
