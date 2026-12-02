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


GRANT UPDATE (next_page_index) ON observed_commit.consumer_state TO shopmate_observed_guard;
GRANT SELECT ("scopeId","receiptId","subjectKind","subjectId","modelVersion","configHash","publicationId","publicationHash",
    "pageId","pageIndex","pageHash","priorPageHash","expectedCursor","nextCursor","terminalCoverageBps","recordedAt"),
  INSERT ("scopeId","receiptId",domain,"subjectKind","subjectId","periodStart","periodEnd",through,"modelVersion","configHash",
    "publicationId","publicationHash","pageId","pageIndex","pageHash","priorPageHash","expectedCursor","nextCursor",
    "terminalCoverageBps","recordCount") ON public.observed_page_receipts TO shopmate_observed_guard;
GRANT SELECT ("scopeId",domain,"payloadHash","originReceiptKey","factBytes"),
  INSERT ("scopeId",domain,"subjectKind","subjectId","factId",sequence,"priorSequence","producerVersion","modelVersion",
    "occurredAt","observedAt","payloadHash",payload,"originReceiptKey","factBytes")
  ON public.observed_facts TO shopmate_observed_guard;
GRANT INSERT ("receiptKey",ordinal,"factKey","scopeId",domain,"subjectKind","subjectId")
  ON public.observed_receipt_members TO shopmate_observed_guard;
GRANT EXECUTE ON FUNCTION public.observed_fact_envelope(public.observed_facts,public.observed_scopes)
  TO shopmate_observed_guard;
CREATE POLICY observed_guard_append ON public.observed_page_receipts FOR INSERT TO shopmate_observed_guard WITH CHECK (true);
CREATE POLICY observed_guard_append ON public.observed_facts FOR INSERT TO shopmate_observed_guard WITH CHECK (true);
CREATE POLICY observed_guard_append ON public.observed_receipt_members FOR INSERT TO shopmate_observed_guard WITH CHECK (true);

CREATE FUNCTION observed_commit.valid_hash(value_ JSONB) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_typeof(value_)='string' AND (value_#>>'{}') COLLATE "C" ~ '^[0-9a-f]{64}$'
$$;

CREATE FUNCTION observed_commit.valid_links(header_ JSONB, index_ INTEGER) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT (
    (prior_='null'::jsonb OR observed_commit.valid_hash(prior_))
    AND (expected_='null'::jsonb OR (jsonb_typeof(expected_)='string'
      AND public.observed_opaque_text(expected_#>>'{}',1024)))
    AND (next_='null'::jsonb OR (jsonb_typeof(next_)='string'
      AND public.observed_opaque_text(next_#>>'{}',1024)))
    AND (coverage_='null'::jsonb OR (public.observed_json_keys(coverage_,ARRAY['coverageBasisPoints'])
      AND public.observed_json_integer(coverage_->'coverageBasisPoints',0,10000)))
    AND (prior_='null'::jsonb)=(index_=0) AND (expected_='null'::jsonb)=(index_=0)
    AND (next_='null'::jsonb)=(coverage_<>'null'::jsonb)
  ) IS TRUE
  FROM (SELECT header_->'priorPageHash',header_->'expectedCursor',header_->'nextCursor',header_->'terminalCoverage')
  AS links(prior_,expected_,next_,coverage_)
$$;
-- Validate the submitted fact on its own terms. The immutable page comparison
-- separately rejects a valid fact that belongs to a different certified witness.
CREATE FUNCTION observed_commit.valid_record(fact_ JSONB) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.observed_json_keys(fact_,ARRAY['schemaVersion','ledgerVersion','binding','generation','domain',
      'subject','factId','sequence','priorVersion','sourceVersion','producerVersion','modelVersion','occurredAt',
      'observedAt','payloadHash','payload'])
    AND fact_->'schemaVersion'='1'::jsonb AND fact_->>'ledgerVersion'='observed-facts-v1'
    AND observed_publication.valid_binding(fact_->'binding')
    AND public.observed_json_integer(fact_->'generation',0,2147483647)
    AND public.observed_subject_valid(domain_,subject_->>'kind',subject_id_)
    AND subject_=observed_publication.subject_json(subject_->>'kind',subject_id_)
    AND (subject_->>'kind'<>'CONNECTION' OR subject_id_=fact_->'binding'->>'connectionId' COLLATE "C")
    AND public.observed_json_id(fact_->'factId') AND public.observed_json_integer(fact_->'sequence',1)
    AND fact_->'sourceVersion'=to_jsonb(prefix_||trim_scale(sequence_)::text)
    AND observed_publication.valid_prior(fact_->'priorVersion',prefix_,sequence_)
    AND public.observed_json_id(fact_->'producerVersion')
    AND fact_->>'modelVersion'='mock-business-observed-v1'
    AND public.observed_json_time(fact_->'occurredAt')<=seen_
    AND observed_commit.valid_hash(fact_->'payloadHash')
    AND public.observed_payload_valid(domain_,fact_->'payload',subject_id_,seen_)
  FROM (SELECT fact_->>'domain' AS domain_,fact_->'subject' AS subject_,
    public.observed_json_time(fact_->'observedAt') AS seen_,
    public.observed_json_number(fact_->'sequence') AS sequence_,
    'observed-v1:g:'||trim_scale(public.observed_json_number(fact_->'generation'))::text||':e:' AS prefix_
  ) AS fields
  CROSS JOIN LATERAL (SELECT coalesce(subject_->>'externalSkuId',subject_->>'externalCampaignId',
    subject_->>'connectionId','') AS subject_id_) AS identity
$$;

CREATE FUNCTION observed_commit.validate_records(records_ JSONB) RETURNS VOID
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE valid_ BOOLEAN;
BEGIN
  -- JSONB may expand an original source page when it renders canonical whitespace.
  IF jsonb_array_length(records_)>200 OR octet_length(records_::text)>2097152 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  SELECT count(*)=count(DISTINCT fact_->>'factId' COLLATE "C")
    AND coalesce(bool_and(observed_commit.valid_record(fact_) IS TRUE
      AND (prior_ IS NULL OR prior_<sequence_)),TRUE)
  INTO valid_
  FROM (
    SELECT fact_,sequence_,lag(sequence_) OVER (ORDER BY ordinal_) AS prior_
    FROM jsonb_array_elements(records_) WITH ORDINALITY AS r(fact_,ordinal_)
    CROSS JOIN LATERAL (SELECT public.observed_json_number(fact_->'sequence') AS sequence_) AS number
  ) AS ordered;
  IF valid_ IS NOT TRUE THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023'; END IF;
END
$$;

CREATE FUNCTION observed_commit.decode_append(request_ JSONB,
  OUT partition observed_publication.request_partition, OUT fence BIGINT, OUT page_index INTEGER
) RETURNS RECORD
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE header_ JSONB; records_ JSONB; fence_ NUMERIC;
BEGIN
  IF pg_column_size(request_)>16777216 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  IF jsonb_typeof(request_) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  records_:=request_->'records';
  header_:=request_-'records';
  partition:=observed_publication.decode_partition(header_,ARRAY[
    'publicationId','publicationHash','pageId','pageIndex','pageHash','priorPageHash','expectedCursor',
    'nextCursor','terminalCoverage','through','fence']);
  fence_:=public.observed_json_number(header_->'fence');
  IF (jsonb_typeof(records_)='array' AND fence_>=1 AND trunc(fence_)=fence_
    AND public.observed_json_id(header_->'publicationId') AND observed_commit.valid_hash(header_->'publicationHash')
    AND public.observed_json_id(header_->'pageId') AND observed_commit.valid_hash(header_->'pageHash')
    AND public.observed_json_integer(header_->'pageIndex',0,4095)
    AND public.observed_json_time(header_->'through')>=partition.period_end) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  page_index:=public.observed_json_number(header_->'pageIndex')::integer;
  IF NOT observed_commit.valid_links(header_,page_index) THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  PERFORM observed_commit.validate_records(records_);
  IF fence_>9007199254740991 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  fence:=fence_::bigint;
END
$$;

CREATE FUNCTION observed_commit.receipt_header(certificate_ JSONB, metadata_ JSONB) RETURNS JSONB
LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT (certificate_-ARRAY['producerVersion','clockRevision','publicationSequence','pageCount',
    'recordCount','chainHash','availableAt','recordedAt']) || metadata_
$$;

CREATE FUNCTION observed_commit.assert_witness(request_ JSONB, header_ JSONB, records_ JSON) RETURNS VOID
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT FROM jsonb_array_elements(request_->'records') AS r(fact_)
    CROSS JOIN LATERAL (SELECT fact_->'payload'->'window' AS fact_window_,request_->'window' AS page_window_) AS windows
    WHERE (
      (fact_->'binding',fact_->'generation',fact_->'domain',fact_->'subject')
        =(request_->'binding',request_->'generation',request_->'domain',request_->'subject')
      AND public.observed_json_time(fact_->'observedAt')<=public.observed_json_time(request_->'through')
      AND (fact_window_ IS NULL OR (
        public.observed_json_time(fact_window_->'periodStart')>=public.observed_json_time(page_window_->'periodStart')
        AND public.observed_json_time(fact_window_->'periodEnd')<=public.observed_json_time(page_window_->'periodEnd')
        AND (fact_window_->'currency',fact_window_->'timezone')=(page_window_->'currency',page_window_->'timezone')
      ))
    ) IS NOT TRUE
  ) THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023'; END IF;
  IF (request_-ARRAY['grantId','fence','records']) IS DISTINCT FROM (header_-ARRAY['modelVersion','configHash'])
    OR request_->'records' IS DISTINCT FROM records_::jsonb THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
END
$$;

CREATE FUNCTION observed_commit.new_receipt(
  scope_ UUID, part_ observed_publication.request_partition, header_ JSONB, count_ INTEGER
) RETURNS UUID
LANGUAGE SQL VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  INSERT INTO public.observed_page_receipts
    ("scopeId","receiptId",domain,"subjectKind","subjectId","periodStart","periodEnd",through,
      "modelVersion","configHash","publicationId","publicationHash","pageId","pageIndex","pageHash",
      "priorPageHash","expectedCursor","nextCursor","terminalCoverageBps","recordCount")
  VALUES (scope_,'orc-'||gen_random_uuid(),part_.domain,part_.subject_kind,part_.subject_id,
    part_.period_start,part_.period_end,public.observed_json_time(header_->'through'),header_->>'modelVersion',
    header_->>'configHash',header_->>'publicationId',header_->>'publicationHash',header_->>'pageId',
    (header_->>'pageIndex')::integer,header_->>'pageHash',header_->>'priorPageHash',header_->>'expectedCursor',
    header_->>'nextCursor',(header_->'terminalCoverage'->>'coverageBasisPoints')::integer,count_)
  RETURNING "receiptKey"
$$;

CREATE FUNCTION observed_commit.ensure_fact(
  scope_ UUID, part_ observed_publication.request_partition, receipt_ UUID, original_ JSON
) RETURNS UUID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE fact_ JSONB:=original_::jsonb; bytes_ BYTEA:=convert_to(original_::text,'UTF8');
  sequence_ BIGINT:=public.observed_json_number(fact_->'sequence')::bigint; identity_ UUID; retained_ BYTEA;
BEGIN
  SELECT f."factKey",f."factBytes" INTO identity_,retained_ FROM public.observed_facts AS f
  WHERE (f."scopeId",f.domain,f.sequence)=(scope_,part_.domain,sequence_);
  IF FOUND THEN
    IF retained_ IS DISTINCT FROM bytes_ THEN
      RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
    END IF;
    RETURN identity_;
  END IF;
  INSERT INTO public.observed_facts
    ("scopeId",domain,"subjectKind","subjectId","factId",sequence,"priorSequence","producerVersion","modelVersion",
      "occurredAt","observedAt","payloadHash",payload,"originReceiptKey","factBytes")
  VALUES (scope_,part_.domain,part_.subject_kind,part_.subject_id,fact_->>'factId',sequence_,
    split_part(fact_->>'priorVersion',':',5)::bigint,fact_->>'producerVersion',fact_->>'modelVersion',
    public.observed_json_time(fact_->'occurredAt'),public.observed_json_time(fact_->'observedAt'),
    fact_->>'payloadHash',fact_->'payload',receipt_,bytes_)
  RETURNING "factKey" INTO identity_;
  RETURN identity_;
END
$$;

CREATE FUNCTION observed_commit.write_page(
  scope_ UUID, part_ observed_publication.request_partition, lease_ observed_commit.consumer_state,
  header_ JSONB, records_ JSON, count_ INTEGER
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE receipt_ UUID; member_ RECORD; fact_ UUID;
BEGIN
  IF lease_.next_page_index>0 AND NOT EXISTS (
    SELECT FROM public.observed_page_receipts AS p WHERE p."scopeId"=scope_
      AND (p."publicationId",p."publicationHash",p."pageIndex",p."pageHash",p."nextCursor")
        =(header_->>'publicationId',header_->>'publicationHash',lease_.next_page_index-1,
          header_->>'priorPageHash',header_->>'expectedCursor')
  ) THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
  receipt_:=observed_commit.new_receipt(scope_,part_,header_,count_);
  FOR member_ IN SELECT original_,ordinal_ FROM json_array_elements(records_) WITH ORDINALITY AS r(original_,ordinal_)
  LOOP
    fact_:=observed_commit.ensure_fact(scope_,part_,receipt_,member_.original_);
    INSERT INTO public.observed_receipt_members
      ("receiptKey",ordinal,"factKey","scopeId",domain,"subjectKind","subjectId")
    VALUES (receipt_,(member_.ordinal_-1)::integer,fact_,scope_,part_.domain,part_.subject_kind,part_.subject_id);
  END LOOP;
  UPDATE observed_commit.consumer_state SET next_page_index=lease_.next_page_index+1
    WHERE manifest_id=lease_.manifest_id;
EXCEPTION WHEN foreign_key_violation OR unique_violation THEN
  RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
END
$$;

CREATE FUNCTION observed_commit.find_receipt(scope_ UUID, part_ observed_publication.request_partition,
  header_ JSONB, count_ INTEGER, OUT identity UUID, OUT receipt_id TEXT, OUT recorded_at TIMESTAMPTZ
) RETURNS RECORD
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  SELECT r."receiptKey",r."receiptId",r."recordedAt" INTO identity,receipt_id,recorded_at
  FROM public.observed_page_receipts AS r
  WHERE (r."scopeId",r.domain,r."subjectKind",r."subjectId",r."periodStart",r."periodEnd",r.through)
    =(scope_,part_.domain,part_.subject_kind,part_.subject_id,part_.period_start,part_.period_end,
      public.observed_json_time(header_->'through'))
    AND (r."modelVersion",r."configHash",r."publicationId",r."publicationHash",r."pageId",r."pageIndex",
      r."pageHash",r."recordCount")=(header_->>'modelVersion',header_->>'configHash',header_->>'publicationId',
      header_->>'publicationHash',header_->>'pageId',(header_->>'pageIndex')::int,header_->>'pageHash',count_)
    AND (r."priorPageHash",r."expectedCursor",r."nextCursor",r."terminalCoverageBps") IS NOT DISTINCT FROM
      (header_->>'priorPageHash',header_->>'expectedCursor',header_->>'nextCursor',
        (header_->'terminalCoverage'->>'coverageBasisPoints')::integer);
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
END
$$;

CREATE FUNCTION observed_commit.member_refs(receipt_ UUID, records_ JSON, count_ INTEGER) RETURNS JSONB
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE refs_ JSONB;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object('factId',f."factId",'sourceVersion',r.original_->>'sourceVersion',
    'payloadHash',f."payloadHash",'originReceiptId',origin."receiptId") ORDER BY m.ordinal),'[]'::jsonb)
  INTO refs_
  FROM json_array_elements(records_) WITH ORDINALITY AS r(original_,ordinal_)
  JOIN public.observed_receipt_members AS m ON (m."receiptKey",m.ordinal)=(receipt_,r.ordinal_-1)
  JOIN public.observed_facts AS f ON f."factKey"=m."factKey" AND f."factBytes"=convert_to(r.original_::text,'UTF8')
  JOIN public.observed_page_receipts AS origin ON origin."receiptKey"=f."originReceiptKey";
  IF jsonb_array_length(refs_)<>count_ THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  RETURN refs_;
END
$$;

-- Returns exactly the ObservedReceiptV1 fields, with database-stamped identity, time and origin refs.
CREATE FUNCTION observed_commit.append_page(request_ JSONB, principal_ TEXT) RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE decoded_ RECORD; pin_ RECORD; page_ RECORD; receipt_ RECORD;
  part_ observed_publication.request_partition; lease_ observed_commit.consumer_state;
  records_ JSON; header_ JSONB; result_ JSONB;
BEGIN
  PERFORM observed_publication.validate_principal(principal_);
  SELECT * INTO decoded_ FROM observed_commit.decode_append(request_);
  part_:=decoded_.partition;
  SELECT * INTO pin_ FROM observed_commit.lock_publication(part_,principal_,
    request_->>'publicationId',request_->>'publicationHash');
  lease_:=observed_commit.lock_lease(pin_.manifest_id);
  PERFORM observed_commit.assert_lease(lease_,principal_,part_.grant_id,decoded_.fence);
  IF decoded_.page_index>lease_.next_page_index THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  SELECT * INTO page_ FROM observed_commit.pin_page(pin_.manifest_id,decoded_.page_index);
  header_:=observed_commit.receipt_header(convert_from(page_.certificate_bytes,'UTF8')::jsonb,
    convert_from(page_.metadata_bytes,'UTF8')::jsonb);
  records_:=convert_from(page_.records_bytes,'UTF8')::json;
  PERFORM observed_commit.assert_witness(request_,header_,records_);
  IF decoded_.page_index=lease_.next_page_index THEN
    PERFORM observed_publication.recheck_authority(pin_.scope_id,principal_,'CONSUME',part_.domain,part_.grant_id);
    PERFORM observed_commit.assert_lease(lease_,principal_,part_.grant_id,decoded_.fence);
    PERFORM observed_commit.write_page(pin_.scope_id,part_,lease_,header_,records_,page_.record_count);
  END IF;
  SELECT * INTO receipt_ FROM observed_commit.find_receipt(pin_.scope_id,part_,header_,page_.record_count);
  result_:=header_||jsonb_build_object('receiptId',receipt_.receipt_id,'recordedAt',
    observed_publication.utc_ms(receipt_.recorded_at),'recordCount',page_.record_count,
    'factRefs',observed_commit.member_refs(receipt_.identity,records_,page_.record_count));
  PERFORM observed_publication.recheck_authority(pin_.scope_id,principal_,'CONSUME',part_.domain,part_.grant_id);
  PERFORM observed_commit.assert_lease(lease_,principal_,part_.grant_id,decoded_.fence);
  RETURN result_;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA observed_commit FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA observed_commit TO shopmate_observed_guard;
GRANT EXECUTE ON FUNCTION observed_commit.acquire_lease(JSONB,TEXT),observed_commit.append_page(JSONB,TEXT)
  TO shopmate_observed_consumer;
ALTER FUNCTION observed_commit.append_page(JSONB,TEXT) OWNER TO shopmate_observed_guard;
ALTER FUNCTION observed_commit.acquire_lease(JSONB,TEXT) OWNER TO shopmate_observed_guard;

COMMIT;
