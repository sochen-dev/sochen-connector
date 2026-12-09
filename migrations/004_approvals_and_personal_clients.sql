-- sochen-connector 0.5: approvals for API tools and gateway calls, and OAuth clients people bring themselves.

-- An approval request for one exact call. The call (tool, arguments, a short summary) is sealed;
-- only the status and times are readable. Single use: "approved" moves to "used" when the call runs.
create table connector_approvals (
  id               text primary key,
  principal_issuer text not null,
  principal_id     text not null,
  app_id           text not null,
  tool             text not null,
  risk             text not null,
  sealed           text not null,
  status           text not null,
  created_at       bigint not null,
  expires_at       bigint not null
);
create index connector_approvals_principal on connector_approvals (principal_issuer, principal_id, created_at);
create index connector_approvals_expiry on connector_approvals (expires_at);

-- A person's own OAuth client for a provider (for example their own Google Cloud project). The id and
-- secret are sealed; the fingerprint is a hash of the client id, so grants can be tied to the client that issued them.
create table connector_personal_clients (
  principal_issuer text not null,
  principal_id     text not null,
  provider         text not null,
  sealed           text not null,
  fingerprint      text not null,
  created_at       bigint not null,
  updated_at       bigint not null,
  primary key (principal_issuer, principal_id, provider)
);
