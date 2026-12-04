-- sochen-connector 0.1: every table is prefixed connector_. Times are ms since the epoch.

create table connector_grants (
  principal_issuer text not null,
  principal_id     text not null,
  app_id           text not null,
  sealed           text not null,
  expires_at       bigint,
  scopes           text[] not null default '{}',
  client_key       text not null,
  written_by       text not null,
  version          integer not null default 1,
  lease_owner      text,
  lease_expires    bigint,
  created_at       bigint not null,
  updated_at       bigint not null,
  primary key (principal_issuer, principal_id, app_id)
);

create table connector_pending (
  id               text primary key,
  principal_issuer text not null,
  principal_id     text not null,
  app_id           text not null,
  state_hash       text not null unique,
  sealed           text not null,
  status           text not null,
  nonce_hash       text,
  outcome          text,
  created_at       bigint not null,
  expires_at       bigint not null
);
create index connector_pending_principal on connector_pending (principal_issuer, principal_id, created_at);
create index connector_pending_expiry on connector_pending (expires_at);

create table connector_clients (
  key          text primary key,
  issuer       text not null,
  redirect_uri text not null,
  sealed       text not null,
  created_at   bigint not null
);

-- Append only: no tokens, no tool arguments, no query strings, no server error text.
create table connector_audit (
  id               text primary key,
  at               bigint not null,
  principal_issuer text not null,
  principal_id     text not null,
  type             text not null,
  app_id           text,
  tool             text,
  risk             text,
  decision         text,
  code             text
);
create index connector_audit_principal on connector_audit (principal_issuer, principal_id, at);
create index connector_audit_at on connector_audit (at);

create function connector_audit_no_update() returns trigger language plpgsql as $$
begin
  raise exception 'connector_audit is append only';
end $$;
create trigger connector_audit_append_only before update on connector_audit
  for each row execute function connector_audit_no_update();

create table connector_revocations (
  id               text primary key,
  principal_issuer text not null,
  principal_id     text not null,
  app_id           text not null,
  sealed           text not null,
  attempts         integer not null default 0,
  next_at          bigint not null,
  created_at       bigint not null
);
create index connector_revocations_due on connector_revocations (next_at);
create index connector_revocations_principal on connector_revocations (principal_issuer, principal_id);

create table connector_counters (
  key          text primary key,
  window_start bigint not null,
  count        integer not null
);
