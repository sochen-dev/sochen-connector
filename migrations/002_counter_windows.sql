-- Counters remember how long their window is, so finished windows can be deleted.
alter table connector_counters add column window_ms bigint not null default 3600000;
