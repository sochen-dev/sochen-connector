-- A claimed revocation is not handed to another worker until the claim runs out.
alter table connector_revocations add column claimed_until bigint;
