BEGIN;

CREATE SCHEMA observed_commit;
REVOKE ALL ON SCHEMA observed_commit FROM PUBLIC;
GRANT USAGE ON SCHEMA observed_commit TO shopmate_observed_guard,shopmate_observed_consumer;

-- The manifest already identifies the exact immutable scope, partition and certificate.
CREATE TABLE observed_commit.consumer_state (
  manifest_id UUID PRIMARY KEY,
  fence BIGINT NOT NULL CHECK (fence BETWEEN 1 AND 9007199254740991),
  lease_grant_id UUID NOT NULL,
  lease_login NAME NOT NULL,
  lease_principal TEXT COLLATE "C" NOT NULL,
  lease_until TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(lease_until)),
  next_page_index INTEGER NOT NULL DEFAULT 0 CHECK (next_page_index BETWEEN 0 AND 4096)
);
ALTER TABLE observed_commit.consumer_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE observed_commit.consumer_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON observed_commit.consumer_state FROM PUBLIC,shopmate_observed_consumer;
GRANT SELECT,INSERT (manifest_id,fence,lease_grant_id,lease_login,lease_principal,lease_until),
  UPDATE (fence,lease_grant_id,lease_login,lease_principal,lease_until)
  ON observed_commit.consumer_state TO shopmate_observed_guard;
CREATE POLICY guard_read ON observed_commit.consumer_state FOR SELECT TO shopmate_observed_guard USING (true);
CREATE POLICY guard_insert ON observed_commit.consumer_state FOR INSERT TO shopmate_observed_guard WITH CHECK (true);
CREATE POLICY guard_renew ON observed_commit.consumer_state FOR UPDATE TO shopmate_observed_guard
  USING (true) WITH CHECK (true);

-- Certificates cannot change or disappear. A foreign key would intercept the legacy TRUNCATE guard.
CREATE FUNCTION observed_commit.check_state_certificate() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM observed_publication.certificates AS c WHERE c.manifest_id=NEW.manifest_id
  ) THEN
    RAISE EXCEPTION 'Observed consumer state requires a certificate'
      USING ERRCODE='23503', CONSTRAINT='observed_consumer_state_certificate';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER checked_certificate BEFORE INSERT OR UPDATE OF manifest_id ON observed_commit.consumer_state
  FOR EACH ROW EXECUTE FUNCTION observed_commit.check_state_certificate();
CREATE TRIGGER retain_fence BEFORE DELETE OR TRUNCATE ON observed_commit.consumer_state
  FOR EACH STATEMENT EXECUTE FUNCTION public.observed_reject_history_mutation();

CREATE FUNCTION observed_commit.decode_lease(request_ JSONB,
  OUT partition observed_publication.request_partition, OUT expected_fence BIGINT
) RETURNS RECORD
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE fence_ NUMERIC;
BEGIN
  partition:=observed_publication.decode_partition(request_,ARRAY['publicationId','publicationHash','expectedFence']);
  fence_:=public.observed_json_number(request_->'expectedFence');
  IF fence_>9007199254740991 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  IF (public.observed_json_id(request_->'publicationId') AND jsonb_typeof(request_->'publicationHash')='string'
    AND request_->>'publicationHash' COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND (request_->'expectedFence'='null'::jsonb OR (fence_>=1 AND trunc(fence_)=fence_))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  expected_fence:=fence_::bigint;
END
$$;

-- Call before taking the consumer-state row lock, including when resuming old certificates.
CREATE FUNCTION observed_commit.lock_publication(
  partition_ observed_publication.request_partition, principal_ TEXT, id_ TEXT, hash_ TEXT,
  OUT scope_id UUID, OUT session_id TEXT, OUT manifest_id UUID, OUT page_count INTEGER
) RETURNS RECORD
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE header_ JSONB; pin_ RECORD;
BEGIN
  SELECT a.scope_id,a.session_id INTO scope_id,session_id FROM observed_publication.lock_authority(
    partition_.binding,partition_.generation,principal_,'CONSUME',partition_.domain,partition_.grant_id) AS a;
  SELECT c.manifest_id,convert_from(c.certificate_bytes,'UTF8')::jsonb INTO manifest_id,header_
  FROM observed_publication.certificates AS c
  WHERE (c.scope_id,c.domain,c.subject_kind,c.subject_id,c.period_start,c.period_end,c.publication_id,c.publication_hash)
    =(lock_publication.scope_id,partition_.domain,partition_.subject_kind,partition_.subject_id,partition_.period_start,
      partition_.period_end,id_,hash_);
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed publication not found' USING ERRCODE='OP004'; END IF;
  SELECT * INTO pin_ FROM observed_publication.runtime_pin(scope_id,session_id);
  IF (header_->>'modelVersion',header_->>'configHash')
    IS DISTINCT FROM ('mock-business-observed-v1'::text,pin_.config_hash) THEN
    RAISE EXCEPTION 'Observed source version mismatch' USING ERRCODE='OP003';
  END IF;
  IF (pin_.available_at>=public.observed_json_time(header_->'availableAt')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001';
  END IF;
  page_count:=(header_->>'pageCount')::integer;
END
$$;

-- Page metadata and record bytes both resolve through the same immutable certificate position.
CREATE FUNCTION observed_commit.pin_page(manifest_ UUID, page_ INTEGER,
  OUT certificate_bytes BYTEA, OUT metadata_bytes BYTEA, OUT records_bytes BYTEA, OUT record_count INTEGER
) RETURNS RECORD
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  SELECT c.certificate_bytes,p.page_metadata_bytes,s.records_bytes,s.record_count
  INTO certificate_bytes,metadata_bytes,records_bytes,record_count
  FROM observed_publication.certificates AS c
  JOIN observed_publication.certificate_pages AS p USING (manifest_id)
  JOIN observed_publication.source_pages AS s USING (manifest_id,page_index)
  WHERE c.manifest_id=manifest_ AND p.page_index=page_;
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed publication not found' USING ERRCODE='OP004'; END IF;
END
$$;

CREATE FUNCTION observed_commit.lock_lease(manifest_ UUID) RETURNS observed_commit.consumer_state
LANGUAGE SQL VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.* FROM observed_commit.consumer_state AS s WHERE s.manifest_id=manifest_ FOR UPDATE
$$;

-- The caller holds the authority and lease locks and rechecks authority independently.
CREATE FUNCTION observed_commit.assert_lease(
  state_ observed_commit.consumer_state, principal_ TEXT, grant_ TEXT, fence_ BIGINT
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (state_.fence=fence_ AND state_.lease_grant_id::text=grant_ COLLATE "C"
    AND state_.lease_login=SESSION_USER AND state_.lease_principal=principal_ COLLATE "C"
    AND state_.lease_until>clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
END
$$;

CREATE FUNCTION observed_commit.lease_deadline(grant_ UUID) RETURNS TIMESTAMPTZ
LANGUAGE SQL VOLATILE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT date_trunc('milliseconds',LEAST(clock_timestamp()+interval '30 seconds',g."expiresAt"))
  FROM public.observed_principal_grants AS g WHERE g."grantId"=grant_
$$;

CREATE FUNCTION observed_commit.write_lease(
  manifest_ UUID, state_ observed_commit.consumer_state, principal_ TEXT, grant_ TEXT, expected_ BIGINT
) RETURNS observed_commit.consumer_state
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE fence_ BIGINT; deadline_ TIMESTAMPTZ;
BEGIN
  IF expected_ IS NOT NULL THEN
    PERFORM observed_commit.assert_lease(state_,principal_,grant_,expected_);
    fence_:=expected_;
  ELSE
    IF state_.lease_until>clock_timestamp() THEN
      RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
    END IF;
    IF state_.fence=9007199254740991 THEN
      RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
    END IF;
    fence_:=COALESCE(state_.fence,0)+1;
  END IF;
  deadline_:=observed_commit.lease_deadline(grant_::uuid);
  INSERT INTO observed_commit.consumer_state
    (manifest_id,fence,lease_grant_id,lease_login,lease_principal,lease_until)
    VALUES (manifest_,fence_,grant_::uuid,SESSION_USER,principal_,deadline_)
  ON CONFLICT (manifest_id) DO UPDATE SET (fence,lease_grant_id,lease_login,lease_principal,lease_until)
    =(EXCLUDED.fence,EXCLUDED.lease_grant_id,EXCLUDED.lease_login,EXCLUDED.lease_principal,EXCLUDED.lease_until)
  RETURNING * INTO state_;
  RETURN state_;
END
$$;

CREATE FUNCTION observed_commit.lease_result(state_ observed_commit.consumer_state, count_ INTEGER) RETURNS JSONB
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE metadata_ JSONB; index_ INTEGER;
BEGIN
  IF state_.next_page_index<count_ THEN
    index_:=state_.next_page_index;
    SELECT convert_from(p.metadata_bytes,'UTF8')::jsonb INTO metadata_
    FROM observed_commit.pin_page(state_.manifest_id,index_) AS p;
  END IF;
  RETURN jsonb_build_object('fence',state_.fence,'expiresAt',observed_publication.utc_ms(state_.lease_until),
    'nextPageIndex',index_,'expectedCursor',metadata_->'expectedCursor');
END
$$;

CREATE FUNCTION observed_commit.acquire_lease(request_ JSONB, principal_ TEXT) RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE decoded_ RECORD; partition_ observed_publication.request_partition; pin_ RECORD;
  state_ observed_commit.consumer_state; result_ JSONB;
BEGIN
  PERFORM observed_publication.validate_principal(principal_);
  SELECT * INTO decoded_ FROM observed_commit.decode_lease(request_);
  partition_:=decoded_.partition;
  SELECT * INTO pin_ FROM observed_commit.lock_publication(partition_,principal_,
    request_->>'publicationId',request_->>'publicationHash');
  state_:=observed_commit.lock_lease(pin_.manifest_id);
  PERFORM observed_publication.recheck_authority(pin_.scope_id,principal_,'CONSUME',partition_.domain,partition_.grant_id);
  state_:=observed_commit.write_lease(pin_.manifest_id,state_,principal_,partition_.grant_id,decoded_.expected_fence);
  result_:=observed_commit.lease_result(state_,pin_.page_count);
  PERFORM observed_publication.recheck_authority(pin_.scope_id,principal_,'CONSUME',partition_.domain,partition_.grant_id);
  PERFORM observed_commit.assert_lease(state_,principal_,partition_.grant_id,state_.fence);
  RETURN result_;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA observed_commit FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA observed_commit TO shopmate_observed_guard;
GRANT EXECUTE ON FUNCTION observed_commit.acquire_lease(JSONB,TEXT) TO shopmate_observed_consumer;
ALTER FUNCTION observed_commit.acquire_lease(JSONB,TEXT) OWNER TO shopmate_observed_guard;

COMMIT;
