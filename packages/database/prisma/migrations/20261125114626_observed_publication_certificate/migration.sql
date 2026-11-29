BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='shopmate_observed_source_attester') THEN
    CREATE ROLE shopmate_observed_source_attester
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='shopmate_observed_source_attester' AND
    (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
    OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member='shopmate_observed_source_attester'::regrole) THEN
    RAISE EXCEPTION 'Unsafe observed source attester role' USING ERRCODE='42501';
  END IF;
END
$$;

-- Reuse the persisted observed grant, scope and authorization protocol.
CREATE OR REPLACE FUNCTION public.observed_capability_role(capability_ TEXT) RETURNS NAME
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE capability_
    WHEN 'PUBLISH' THEN 'shopmate_observed_publisher'
    WHEN 'CONSUME' THEN 'shopmate_observed_consumer'
    WHEN 'READ' THEN 'shopmate_observed_reader'
    WHEN 'PROVISION_DEFINITION' THEN 'shopmate_observed_definition_provisioner'
    WHEN 'ATTEST_SOURCE' THEN 'shopmate_observed_source_attester'
  END::name
$$;

CREATE SCHEMA observed_publication;
REVOKE ALL ON SCHEMA observed_publication FROM PUBLIC,shopmate_observed_publisher,shopmate_observed_consumer,
  shopmate_observed_reader,shopmate_observed_definition_provisioner,shopmate_observed_source_attester;
GRANT USAGE ON SCHEMA observed_publication TO shopmate_observed_guard,shopmate_observed_source_attester;

CREATE TABLE observed_publication.source_manifests (
  manifest_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_id UUID NOT NULL,
  domain TEXT COLLATE "C" NOT NULL,
  subject_kind TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  through TIMESTAMPTZ NOT NULL,
  model_version TEXT COLLATE "C" NOT NULL CHECK (model_version='mock-business-observed-v1'),
  config_hash TEXT COLLATE "C" NOT NULL CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  producer_version TEXT COLLATE "C" NOT NULL CHECK (public.observed_opaque_text(producer_version,256)),
  page_count INTEGER NOT NULL CHECK (page_count BETWEEN 1 AND 4096),
  UNIQUE (scope_id,domain,subject_kind,subject_id,period_start,period_end,through),
  UNIQUE (manifest_id,scope_id,domain,subject_kind,subject_id,period_start,period_end),
  CHECK (public.observed_subject_valid(domain,subject_kind,subject_id) IS TRUE),
  CHECK (period_start<period_end AND period_end<=through AND public.observed_time(period_start)
    AND public.observed_time(period_end) AND public.observed_time(through))
);

-- The existing scope cannot change or be deleted. An INSERT-time link preserves the
-- legacy ledger's TRUNCATE error, which a new foreign-key precheck would override.
CREATE FUNCTION observed_publication.check_manifest_scope() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.observed_scopes AS s WHERE s."scopeId"=NEW.scope_id
      AND (NEW.subject_kind<>'CONNECTION' OR s."connectionId"=NEW.subject_id)) THEN
    RAISE EXCEPTION 'Observed source scope unavailable'
      USING ERRCODE='23503', CONSTRAINT='observed_source_manifests_scope';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER observed_source_manifests_scope BEFORE INSERT ON observed_publication.source_manifests
  FOR EACH ROW EXECUTE FUNCTION observed_publication.check_manifest_scope();

CREATE TABLE observed_publication.source_pages (
  manifest_id UUID NOT NULL REFERENCES observed_publication.source_manifests(manifest_id) ON DELETE RESTRICT,
  page_index INTEGER NOT NULL CHECK (page_index BETWEEN 0 AND 4095),
  records_bytes BYTEA NOT NULL CHECK (octet_length(records_bytes) BETWEEN 2 AND 1048576),
  records_hash TEXT COLLATE "C" NOT NULL CHECK (records_hash=encode(sha256(records_bytes),'hex')),
  record_count INTEGER NOT NULL CHECK (record_count BETWEEN 0 AND 200),
  first_sequence BIGINT,
  last_sequence BIGINT,
  PRIMARY KEY (manifest_id,page_index),
  CHECK (((record_count=0 AND first_sequence IS NULL AND last_sequence IS NULL)
    OR (record_count>0 AND first_sequence>=1 AND first_sequence<=last_sequence
      AND last_sequence<=9007199254740991)) IS TRUE)
);

-- The frozen publication chain permits each fact ID only once across its pages.
CREATE TABLE observed_publication.source_fact_ids (
  manifest_id UUID NOT NULL,
  page_index INTEGER NOT NULL,
  fact_id TEXT COLLATE "C" NOT NULL CHECK (public.observed_opaque_text(fact_id,256)),
  sequence BIGINT NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (manifest_id,fact_id),
  FOREIGN KEY (manifest_id,page_index)
    REFERENCES observed_publication.source_pages(manifest_id,page_index) ON DELETE RESTRICT
);

CREATE TABLE observed_publication.source_fact_versions (
  scope_id UUID NOT NULL,
  domain TEXT COLLATE "C" NOT NULL,
  sequence BIGINT NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  fact_id TEXT COLLATE "C" NOT NULL CHECK (public.observed_opaque_text(fact_id,256)),
  subject_kind TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  prior_sequence BIGINT CHECK (prior_sequence BETWEEN 1 AND sequence-1),
  observed_at TIMESTAMPTZ NOT NULL CHECK (public.observed_time(observed_at)),
  fact_hash TEXT COLLATE "C" NOT NULL CHECK (fact_hash ~ '^[0-9a-f]{64}$'),
  manifest_id UUID NOT NULL,
  page_index INTEGER NOT NULL,
  PRIMARY KEY (scope_id,domain,sequence),
  CHECK (public.observed_subject_valid(domain,subject_kind,subject_id) IS TRUE),
  FOREIGN KEY (manifest_id,page_index)
    REFERENCES observed_publication.source_pages(manifest_id,page_index) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX source_fact_versions_root ON observed_publication.source_fact_versions
  (scope_id,domain,fact_id) WHERE prior_sequence IS NULL;
-- A scoped prior sequence can have only one child, even before the prior is visible.
CREATE UNIQUE INDEX source_fact_versions_child ON observed_publication.source_fact_versions
  (scope_id,domain,prior_sequence) WHERE prior_sequence IS NOT NULL;

CREATE TABLE observed_publication.source_terminals (
  manifest_id UUID PRIMARY KEY REFERENCES observed_publication.source_manifests(manifest_id) ON DELETE RESTRICT,
  eligible_count BIGINT NOT NULL CHECK (eligible_count BETWEEN 0 AND 9007199254740991),
  covered_count BIGINT NOT NULL CHECK (covered_count BETWEEN 0 AND eligible_count)
);

CREATE TABLE observed_publication.certificates (
  manifest_id UUID PRIMARY KEY REFERENCES observed_publication.source_terminals(manifest_id) ON DELETE RESTRICT,
  scope_id UUID NOT NULL,
  domain TEXT COLLATE "C" NOT NULL,
  subject_kind TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  publication_sequence BIGINT NOT NULL CHECK (publication_sequence BETWEEN 1 AND 9007199254740991),
  publication_id TEXT COLLATE "C" NOT NULL CHECK (public.observed_opaque_text(publication_id,256)),
  publication_hash TEXT COLLATE "C" NOT NULL CHECK (publication_hash ~ '^[0-9a-f]{64}$'),
  certificate_bytes BYTEA NOT NULL CHECK (octet_length(certificate_bytes) BETWEEN 2 AND 8192),
  UNIQUE (scope_id,domain,subject_kind,subject_id,period_start,period_end,publication_sequence),
  UNIQUE (scope_id,publication_id),
  FOREIGN KEY (manifest_id,scope_id,domain,subject_kind,subject_id,period_start,period_end)
    REFERENCES observed_publication.source_manifests
      (manifest_id,scope_id,domain,subject_kind,subject_id,period_start,period_end) ON DELETE RESTRICT
);

-- A certified page joins immutable metadata to the exact original record array through its key.
CREATE TABLE observed_publication.certificate_pages (
  manifest_id UUID NOT NULL REFERENCES observed_publication.certificates(manifest_id) ON DELETE RESTRICT,
  page_index INTEGER NOT NULL,
  page_metadata_bytes BYTEA NOT NULL CHECK (octet_length(page_metadata_bytes) BETWEEN 2 AND 8192),
  PRIMARY KEY (manifest_id,page_index),
  FOREIGN KEY (manifest_id,page_index)
    REFERENCES observed_publication.source_pages(manifest_id,page_index) ON DELETE RESTRICT
);

DO $$
DECLARE table_ TEXT;
BEGIN
  FOREACH table_ IN ARRAY ARRAY['source_manifests','source_pages','source_fact_ids','source_fact_versions',
    'source_terminals','certificates','certificate_pages']
  LOOP
    EXECUTE format('ALTER TABLE observed_publication.%I ENABLE ROW LEVEL SECURITY',table_);
    EXECUTE format('ALTER TABLE observed_publication.%I FORCE ROW LEVEL SECURITY',table_);
    EXECUTE format('REVOKE ALL ON observed_publication.%I FROM PUBLIC,shopmate_observed_publisher,
      shopmate_observed_consumer,shopmate_observed_reader,shopmate_observed_definition_provisioner,
      shopmate_observed_source_attester',table_);
    EXECUTE format('GRANT SELECT,INSERT ON observed_publication.%I TO shopmate_observed_guard',table_);
    EXECUTE format('CREATE POLICY guard_read ON observed_publication.%I FOR SELECT TO shopmate_observed_guard USING (true)',table_);
    EXECUTE format('CREATE POLICY guard_insert ON observed_publication.%I FOR INSERT TO shopmate_observed_guard WITH CHECK (true)',table_);
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON observed_publication.%I
      FOR EACH STATEMENT EXECUTE FUNCTION public.observed_reject_history_mutation()',table_);
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA demo,mock_platform TO shopmate_observed_guard;
GRANT SELECT (id,"organizationId","workspaceId","storeId","connectionId","externalStoreId",
  "generatorVersion","configHash","clockNow","clockRevision")
  ON demo."DemoCommerceSession" TO shopmate_observed_guard;
GRANT SELECT ("sessionId","organizationId","workspaceId","storeId","connectionId","externalStoreId",
  generation,"generatorVersion","configHash") ON mock_platform."Runtime" TO shopmate_observed_guard;
CREATE POLICY observed_publication_guard_read ON demo."DemoCommerceSession"
  FOR SELECT TO shopmate_observed_guard USING (true);
CREATE POLICY observed_publication_guard_read ON mock_platform."Runtime"
  FOR SELECT TO shopmate_observed_guard USING ("generatorVersion"='mock-source-v3');
GRANT EXECUTE ON FUNCTION demo.lock_source_control(TEXT) TO shopmate_observed_guard;

-- The guard reuses the pure observed storage validators without opening their privileges to callers.
GRANT EXECUTE ON FUNCTION public.observed_time(TIMESTAMPTZ),public.observed_opaque_text(TEXT,INTEGER),
  public.observed_subject_valid(TEXT,TEXT,TEXT),public.observed_json_keys(JSONB,TEXT[]),
  public.observed_json_id(JSONB),public.observed_json_number(JSONB),
  public.observed_json_integer(JSONB,BIGINT,BIGINT),public.observed_payload_sku(JSONB,TEXT),
  public.observed_finance_line(JSONB,TEXT),public.observed_frozen_cost(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_refund_allocation(JSONB,TEXT,TIMESTAMPTZ),public.observed_return_receipt(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_closed_window(JSONB,TIMESTAMPTZ),public.observed_measurement_quality(JSONB,BOOLEAN,TEXT,BOOLEAN),
  public.observed_fee(JSONB,TIMESTAMPTZ),public.observed_traffic(JSONB,TIMESTAMPTZ),
  public.observed_campaign_date(JSONB,JSONB),public.observed_campaign(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_listing(JSONB,TEXT,TIMESTAMPTZ),public.observed_price(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_payload_location(JSONB,TEXT),public.observed_inventory_lot(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_json_hours(JSONB),public.observed_supply_quality(JSONB,BOOLEAN,BOOLEAN),
  public.observed_supplier_notice(JSONB,TEXT,TIMESTAMPTZ),public.observed_inventory_position(JSONB,TEXT,TIMESTAMPTZ),
  public.observed_sync_transition(JSONB,TIMESTAMPTZ),public.observed_payload_valid(TEXT,JSONB,TEXT,TIMESTAMPTZ)
  TO shopmate_observed_guard;

CREATE FUNCTION observed_publication.binding_json(scope_ public.observed_scopes) RETURNS JSONB
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('organizationId',scope_."organizationId",'workspaceId',scope_."workspaceId",
    'storeId',scope_."storeId",'connectionId',scope_."connectionId",'externalStoreId',scope_."externalStoreId")
$$;

CREATE FUNCTION observed_publication.subject_json(kind_ TEXT, subject_ TEXT) RETURNS JSONB
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('kind',kind_) || CASE kind_
    WHEN 'SKU' THEN jsonb_build_object('externalSkuId',subject_)
    WHEN 'CAMPAIGN' THEN jsonb_build_object('externalCampaignId',subject_)
    WHEN 'CONNECTION' THEN jsonb_build_object('connectionId',subject_)
    ELSE '{}'::jsonb END
$$;

CREATE FUNCTION observed_publication.login_separate(capability_ TEXT) RETURNS BOOLEAN
LANGUAGE SQL STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.observed_login_safe(SESSION_USER::text,capability_)
    AND (SELECT count(*)=1 FROM pg_catalog.pg_roles AS r
      WHERE r.rolname IN ('shopmate_observed_source_attester','shopmate_observed_publisher','shopmate_observed_consumer')
        AND pg_has_role(SESSION_USER,r.oid,'MEMBER'))
$$;

CREATE FUNCTION observed_publication.recheck_authority(
  scope_ UUID, principal_ TEXT, capability_ TEXT, domain_ TEXT, grant_ TEXT
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF grant_ IS NULL OR observed_publication.login_separate(capability_) IS NOT TRUE THEN
    RAISE EXCEPTION 'Observed scope access denied' USING ERRCODE='42501';
  END IF;
  PERFORM public.observed_authorize(scope_,principal_,capability_,domain_,grant_);
END
$$;

-- A nonlocking grant witness prevents an untrusted caller from selecting the source-control lock.
-- Reset takes source control first. The row-lock order remains binding, grant, organization, workspace.
CREATE FUNCTION observed_publication.lock_authority(
  binding_ JSONB, generation_ INTEGER, principal_ TEXT, capability_ TEXT, domain_ TEXT, grant_ TEXT,
  OUT scope_id UUID, OUT session_id TEXT
) RETURNS RECORD
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation')<>'read committed'
    OR current_setting('role') NOT IN ('none',SESSION_USER)
    OR capability_ IS NULL OR capability_ NOT IN ('ATTEST_SOURCE','PUBLISH','CONSUME')
    OR observed_publication.login_separate(capability_) IS NOT TRUE
    OR octet_length(grant_) IS NULL OR octet_length(grant_)<>36
    OR pg_column_size(binding_)>4096 THEN
    RAISE EXCEPTION 'Observed scope access denied' USING ERRCODE='42501';
  END IF;
  SELECT s."scopeId",d.id INTO scope_id,session_id
  FROM public.observed_scopes AS s JOIN public.observed_principal_grants AS g ON g."scopeId"=s."scopeId"
  LEFT JOIN demo."DemoCommerceSession" AS d
    ON (d."connectionId",d."organizationId",d."workspaceId",d."storeId",d."externalStoreId")
      =(s."connectionId",s."organizationId",s."workspaceId",s."storeId",s."externalStoreId")
  WHERE s."connectionId"=binding_->>'connectionId' COLLATE "C" AND s.generation=generation_
    AND observed_publication.binding_json(s)=binding_
    AND g."grantId"::text=grant_ COLLATE "C" AND g."databaseRole"=SESSION_USER
    AND g."principalUserId"=principal_ COLLATE "C" AND g.capability=capability_ COLLATE "C"
    AND domain_ COLLATE "C"=ANY(g."allowedDomains") AND g.active AND g."expiresAt">clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed scope access denied' USING ERRCODE='42501'; END IF;
  IF session_id IS NULL THEN RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001'; END IF;
  PERFORM demo.lock_source_control(session_id);
  PERFORM observed_publication.recheck_authority(scope_id,principal_,capability_,domain_,grant_);
END
$$;

-- P03-031 validates the full v3 binding, model, canonical config digest and calendar on
-- Runtime INSERT. Here the locked, active demo session must still select that admitted pin.
CREATE FUNCTION observed_publication.runtime_pin(scope_ UUID, session_ TEXT)
RETURNS TABLE (config_hash TEXT, available_at TIMESTAMPTZ, clock_revision INTEGER)
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RETURN QUERY
  SELECT r."configHash",d."clockNow" AT TIME ZONE 'UTC',d."clockRevision"
  FROM public.observed_scopes AS s JOIN demo."DemoCommerceSession" AS d
    ON (d."connectionId",d."organizationId",d."workspaceId",d."storeId",d."externalStoreId")
      =(s."connectionId",s."organizationId",s."workspaceId",s."storeId",s."externalStoreId")
  JOIN mock_platform."Runtime" AS r
    ON (r."sessionId",r.generation,r."connectionId",r."organizationId",r."workspaceId",r."storeId",r."externalStoreId")
      =(d.id,s.generation,s."connectionId",s."organizationId",s."workspaceId",s."storeId",s."externalStoreId")
  WHERE s."scopeId"=scope_ AND d.id=session_
    AND d."generatorVersion"='mock-source-v3' AND r."generatorVersion"=d."generatorVersion"
    AND r."configHash"=d."configHash" AND d."clockRevision">=0
    AND public.observed_time(d."clockNow" AT TIME ZONE 'UTC');
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001'; END IF;
END
$$;

CREATE FUNCTION observed_publication.validate_manifest(
  scope_ UUID, session_ TEXT, config_hash_ TEXT, model_ TEXT, through_ TIMESTAMPTZ
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE pin_ RECORD;
BEGIN
  SELECT * INTO pin_ FROM observed_publication.runtime_pin(scope_,session_);
  IF config_hash_ IS DISTINCT FROM pin_.config_hash OR model_ IS DISTINCT FROM 'mock-business-observed-v1' THEN
    RAISE EXCEPTION 'Observed source version mismatch' USING ERRCODE='OP003';
  END IF;
  IF through_ IS NULL OR through_>pin_.available_at THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
END
$$;

CREATE FUNCTION observed_publication.stage_manifest(
  binding_ JSONB, generation_ INTEGER, principal_ TEXT, grant_ TEXT, domain_ TEXT, kind_ TEXT, subject_ TEXT,
  start_ TIMESTAMPTZ, end_ TIMESTAMPTZ, through_ TIMESTAMPTZ, model_ TEXT, config_ TEXT, producer_ TEXT, pages_ INTEGER
) RETURNS UUID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE auth_ RECORD; existing_ observed_publication.source_manifests;
BEGIN
  SELECT * INTO auth_ FROM observed_publication.lock_authority(binding_,generation_,principal_,'ATTEST_SOURCE',domain_,grant_);
  IF (public.observed_subject_valid(domain_,kind_,subject_)
    AND (kind_<>'CONNECTION' OR subject_=binding_->>'connectionId' COLLATE "C")
    AND public.observed_time(start_) AND public.observed_time(end_) AND public.observed_time(through_)
    AND start_<end_ AND end_<=through_ AND config_ COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND public.observed_opaque_text(producer_,256) AND pages_ BETWEEN 1 AND 4096) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  PERFORM observed_publication.validate_manifest(auth_.scope_id,auth_.session_id,config_,model_,through_);
  SELECT * INTO existing_ FROM observed_publication.source_manifests AS m
    WHERE (m.scope_id,m.domain,m.subject_kind,m.subject_id,m.period_start,m.period_end,m.through)
      =(auth_.scope_id,domain_,kind_,subject_,start_,end_,through_);
  IF FOUND THEN
    IF (existing_.model_version,existing_.config_hash,existing_.producer_version,existing_.page_count)
        IS DISTINCT FROM (model_,config_,producer_,pages_) THEN
      RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
    END IF;
    PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,'ATTEST_SOURCE',domain_,grant_);
    RETURN existing_.manifest_id;
  END IF;
  PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,'ATTEST_SOURCE',domain_,grant_);
  INSERT INTO observed_publication.source_manifests
    (scope_id,domain,subject_kind,subject_id,period_start,period_end,through,model_version,config_hash,producer_version,page_count)
    VALUES (auth_.scope_id,domain_,kind_,subject_,start_,end_,through_,model_,config_,producer_,pages_)
    RETURNING manifest_id INTO existing_.manifest_id;
  RETURN existing_.manifest_id;
END
$$;

CREATE FUNCTION observed_publication.lock_manifest(manifest_ UUID, principal_ TEXT, grant_ TEXT)
RETURNS observed_publication.source_manifests
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_ observed_publication.source_manifests; binding_ JSONB; generation_ INTEGER; auth_ RECORD;
BEGIN
  SELECT * INTO source_ FROM observed_publication.source_manifests AS m WHERE m.manifest_id=manifest_;
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed scope access denied' USING ERRCODE='42501'; END IF;
  SELECT observed_publication.binding_json(s),s.generation INTO binding_,generation_
  FROM public.observed_scopes AS s WHERE s."scopeId"=source_.scope_id;
  SELECT * INTO auth_ FROM observed_publication.lock_authority(binding_,generation_,principal_,'ATTEST_SOURCE',source_.domain,grant_);
  PERFORM observed_publication.validate_manifest(auth_.scope_id,auth_.session_id,source_.config_hash,source_.model_version,source_.through);
  RETURN source_;
END
$$;

CREATE FUNCTION observed_publication.valid_prior(prior_ JSONB, prefix_ TEXT, sequence_ NUMERIC)
RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE
    WHEN prior_='null'::jsonb THEN TRUE
    WHEN jsonb_typeof(prior_)='string' AND starts_with(prior_#>>'{}',prefix_)
      AND tail_ ~ '^[1-9][0-9]{0,15}$' THEN tail_::numeric<sequence_
    ELSE FALSE
  END FROM (SELECT substr(prior_#>>'{}',length(prefix_)+1) AS tail_) AS parts
$$;

-- observed-payload-v1 preimage: the original UTF-8 JSON value of the payload member.
-- JSON (not JSONB) preserves its key order, internal whitespace and escape spelling.
CREATE FUNCTION observed_publication.valid_record(
  original_ JSON, source_ observed_publication.source_manifests, scope_ public.observed_scopes
) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.observed_json_keys(f_,ARRAY['schemaVersion','ledgerVersion','binding','generation','domain',
      'subject','factId','sequence','priorVersion','sourceVersion','producerVersion','modelVersion',
      'occurredAt','observedAt','payloadHash','payload'])
    AND f_->'schemaVersion'='1'::jsonb AND f_->>'ledgerVersion'='observed-facts-v1'
    AND f_->'binding'=observed_publication.binding_json(scope_) AND f_->'generation'=to_jsonb(scope_.generation)
    AND f_->>'domain'=source_.domain
    AND f_->'subject'=observed_publication.subject_json(source_.subject_kind,source_.subject_id)
    AND public.observed_json_id(f_->'factId') AND public.observed_json_integer(f_->'sequence',1)
    AND f_->'sourceVersion'=to_jsonb(prefix_||trim_scale(public.observed_json_number(f_->'sequence'))::text)
    AND observed_publication.valid_prior(f_->'priorVersion',prefix_,public.observed_json_number(f_->'sequence'))
    AND f_->'producerVersion'=to_jsonb(source_.producer_version) AND f_->'modelVersion'=to_jsonb(source_.model_version)
    AND public.observed_json_time(f_->'occurredAt')<=seen_ AND seen_<=source_.through
    AND f_->'payloadHash'=to_jsonb(encode(sha256(convert_to((original_->'payload')::text,'UTF8')),'hex'))
    AND public.observed_payload_valid(source_.domain,f_->'payload',source_.subject_id,seen_)
    AND (source_.domain NOT IN ('FEE','TRAFFIC','CAMPAIGN_MEASUREMENT') OR (
      public.observed_json_time(f_->'payload'->'window'->'periodStart')>=source_.period_start
      AND public.observed_json_time(f_->'payload'->'window'->'periodEnd')<=source_.period_end))
  FROM (SELECT original_::jsonb AS f_) AS record
  CROSS JOIN LATERAL (SELECT public.observed_json_time(f_->'observedAt') AS seen_,
    'observed-v1:g:'||scope_.generation||':e:' AS prefix_) AS context
$$;

CREATE FUNCTION observed_publication.source_page_json(bytes_ BYTEA) RETURNS JSON
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE raw_ TEXT;
BEGIN
  IF octet_length(bytes_)>1048576 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  raw_:=convert_from(bytes_,'UTF8');
  IF (raw_ IS JSON ARRAY WITH UNIQUE KEYS) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  IF json_array_length(raw_::json)>200 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  RETURN raw_::json;
END
$$;

CREATE FUNCTION observed_publication.inspect_source_page(
  source_ observed_publication.source_manifests, bytes_ BYTEA,
  OUT record_count INTEGER, OUT first_sequence BIGINT, OUT last_sequence BIGINT, OUT versions JSONB
) RETURNS RECORD
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE page_ JSON; scope_ public.observed_scopes; ordered_ BOOLEAN; unique_ BOOLEAN; valid_ BOOLEAN;
BEGIN
  page_:=observed_publication.source_page_json(bytes_);
  SELECT * INTO scope_ FROM public.observed_scopes AS s WHERE s."scopeId"=source_.scope_id;
  -- The source fact version v1 hash covers the original UTF-8 fact object excluding array delimiters.
  SELECT count(*)::integer,min(sequence_)::bigint,max(sequence_)::bigint,
    coalesce(jsonb_agg(jsonb_build_object('sequence',sequence_,'fact_id',fact_id_,
      'fact_hash',encode(sha256(convert_to(original_::text,'UTF8')),'hex'),'observed_at',original_->>'observedAt',
      'prior_sequence',CASE WHEN record_valid_ THEN split_part(original_->>'priorVersion',':',5)::bigint END)),
      '[]'::jsonb),
    bool_and(prior_ IS NULL OR prior_<sequence_),count(*)=count(DISTINCT fact_id_ COLLATE "C"),
    bool_and(record_valid_ IS TRUE)
  INTO record_count,first_sequence,last_sequence,versions,ordered_,unique_,valid_
  FROM (SELECT original_,original_->>'factId' AS fact_id_,ordinal_,sequence_,
      lag(sequence_) OVER (ORDER BY ordinal_) AS prior_,
      observed_publication.valid_record(original_,source_,scope_) AS record_valid_
    FROM json_array_elements(page_) WITH ORDINALITY AS records(original_,ordinal_)
    CROSS JOIN LATERAL (SELECT public.observed_json_number(original_::jsonb->'sequence') AS sequence_) AS n) AS decoded;
  IF NOT unique_ OR (record_count>0 AND valid_ IS NOT TRUE) THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  IF ordered_ IS FALSE THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
EXCEPTION
  WHEN SQLSTATE '22003' THEN RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  WHEN data_exception THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
END
$$;

CREATE FUNCTION observed_publication.append_source_fact_ids(manifest_ UUID, position_ INTEGER, claims_ JSONB)
RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE inserted_ INTEGER;
BEGIN
  INSERT INTO observed_publication.source_fact_ids (manifest_id,page_index,fact_id,sequence)
    SELECT manifest_,position_,v.fact_id,v.sequence
    FROM jsonb_to_recordset(claims_) AS v(sequence BIGINT,fact_id TEXT)
    ON CONFLICT (manifest_id,fact_id) DO NOTHING;
  GET DIAGNOSTICS inserted_=ROW_COUNT;
  -- Roll back the page and its memberships together without exposing the conflicting ID.
  IF inserted_<>jsonb_array_length(claims_) THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
END
$$;

CREATE FUNCTION observed_publication.append_source_fact_versions(
  source_ observed_publication.source_manifests, position_ INTEGER, claims_ JSONB
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO observed_publication.source_fact_versions
    (scope_id,domain,sequence,fact_id,subject_kind,subject_id,prior_sequence,observed_at,fact_hash,manifest_id,page_index)
    SELECT source_.scope_id,source_.domain,v.sequence,v.fact_id,source_.subject_kind,source_.subject_id,
      v.prior_sequence,v.observed_at,v.fact_hash,source_.manifest_id,position_
    FROM jsonb_to_recordset(claims_) AS
      v(sequence BIGINT,fact_id TEXT,prior_sequence BIGINT,observed_at TIMESTAMPTZ,fact_hash TEXT)
    ON CONFLICT DO NOTHING;
  -- A skipped insert can only be an exact reuse. A prior and its child may arrive in either order.
  IF EXISTS (
    WITH claims AS (
      SELECT * FROM jsonb_to_recordset(claims_) AS v(sequence BIGINT,fact_id TEXT,prior_sequence BIGINT,fact_hash TEXT)
    )
    SELECT 1 FROM claims AS v LEFT JOIN observed_publication.source_fact_versions AS stored
      ON (stored.scope_id,stored.domain,stored.sequence)=(source_.scope_id,source_.domain,v.sequence)
      WHERE stored.fact_hash IS DISTINCT FROM v.fact_hash
    UNION ALL
    SELECT 1 FROM claims AS v JOIN observed_publication.source_fact_versions AS prior
      ON (prior.scope_id,prior.domain,prior.sequence)=(source_.scope_id,source_.domain,v.prior_sequence)
      WHERE (prior.fact_id,prior.subject_kind,prior.subject_id)
        IS DISTINCT FROM (v.fact_id,source_.subject_kind,source_.subject_id)
    UNION ALL
    SELECT 1 FROM claims AS v JOIN observed_publication.source_fact_versions AS child
      ON (child.scope_id,child.domain,child.prior_sequence)=(source_.scope_id,source_.domain,v.sequence)
      WHERE (child.fact_id,child.subject_kind,child.subject_id)
        IS DISTINCT FROM (v.fact_id,source_.subject_kind,source_.subject_id)
  ) THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
END
$$;

CREATE FUNCTION observed_publication.check_source_page_order(manifest_ UUID, position_ INTEGER, first_ BIGINT)
RETURNS VOID
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior_ BIGINT;
BEGIN
  IF position_=0 THEN RETURN; END IF;
  SELECT p.last_sequence INTO prior_ FROM observed_publication.source_pages AS p
    WHERE p.manifest_id=manifest_ AND p.page_index=position_-1;
  IF prior_ IS NULL OR prior_>=first_ THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
END
$$;

CREATE FUNCTION observed_publication.stage_page(
  manifest_ UUID, principal_ TEXT, grant_ TEXT, position_ INTEGER, bytes_ BYTEA
) RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_ observed_publication.source_manifests; stats_ RECORD; existing_ BYTEA;
BEGIN
  source_:=observed_publication.lock_manifest(manifest_,principal_,grant_);
  IF position_ IS NULL OR position_ NOT BETWEEN 0 AND source_.page_count-1 THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  -- A completed source can be retried after a lost response without adding pages.
  SELECT p.records_bytes INTO existing_ FROM observed_publication.source_pages AS p
    WHERE p.manifest_id=manifest_ AND p.page_index=position_;
  IF FOUND THEN
    IF existing_ IS DISTINCT FROM bytes_ THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
    PERFORM observed_publication.recheck_authority(source_.scope_id,principal_,'ATTEST_SOURCE',source_.domain,grant_);
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM observed_publication.source_terminals AS t WHERE t.manifest_id=manifest_) THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  SELECT * INTO stats_ FROM observed_publication.inspect_source_page(source_,bytes_);
  IF stats_.record_count=0 AND source_.page_count<>1 THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  PERFORM observed_publication.check_source_page_order(manifest_,position_,stats_.first_sequence);
  PERFORM observed_publication.recheck_authority(source_.scope_id,principal_,'ATTEST_SOURCE',source_.domain,grant_);
  INSERT INTO observed_publication.source_pages
    (manifest_id,page_index,records_bytes,records_hash,record_count,first_sequence,last_sequence)
    VALUES (manifest_,position_,bytes_,encode(sha256(bytes_),'hex'),
      stats_.record_count,stats_.first_sequence,stats_.last_sequence);
  PERFORM observed_publication.append_source_fact_ids(manifest_,position_,stats_.versions);
  PERFORM observed_publication.append_source_fact_versions(source_,position_,stats_.versions);
END
$$;

CREATE FUNCTION observed_publication.coverage_bps(eligible_ BIGINT, covered_ BIGINT) RETURNS INTEGER
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE eligible_ WHEN 0 THEN 10000 ELSE div(covered_::numeric*10000,eligible_)::integer END
$$;

-- Only a terminal-attested manifest makes its exact selected versions authoritative for other snapshots.
-- Reused versions may have originated in a different manifest. Eligibility follows the scoped membership and observedAt.
CREATE FUNCTION observed_publication.check_source_lineage(
  source_ observed_publication.source_manifests, complete_ BOOLEAN
) RETURNS VOID
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (
    WITH latest AS (
      SELECT f.fact_id,max(f.sequence) AS sequence
      FROM observed_publication.source_manifests AS m
      JOIN observed_publication.source_fact_ids AS f USING (manifest_id)
      JOIN observed_publication.source_fact_versions AS v
        ON (v.scope_id,v.domain,v.sequence,v.fact_id)=(m.scope_id,m.domain,f.sequence,f.fact_id)
      LEFT JOIN observed_publication.source_terminals AS t ON t.manifest_id=m.manifest_id
      WHERE (m.scope_id,m.domain,m.subject_kind,m.subject_id,m.period_start,m.period_end)
        =(source_.scope_id,source_.domain,source_.subject_kind,source_.subject_id,source_.period_start,source_.period_end)
        AND v.observed_at<=source_.through AND (m.manifest_id=source_.manifest_id OR t.manifest_id IS NOT NULL)
      GROUP BY f.fact_id
    ), candidate AS (
      SELECT f.fact_id,f.sequence FROM observed_publication.source_fact_ids AS f
      WHERE f.manifest_id=source_.manifest_id
    )
    SELECT FROM latest FULL JOIN candidate USING (fact_id)
    WHERE latest.sequence IS DISTINCT FROM candidate.sequence
      AND (complete_ OR candidate.sequence IS NOT NULL)
  ) THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
END
$$;

CREATE FUNCTION observed_publication.stage_terminal(
  manifest_ UUID, principal_ TEXT, grant_ TEXT, eligible_ BIGINT, covered_ BIGINT
) RETURNS INTEGER
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_ observed_publication.source_manifests; existing_ observed_publication.source_terminals; records_ BIGINT;
BEGIN
  source_:=observed_publication.lock_manifest(manifest_,principal_,grant_);
  IF eligible_>9007199254740991 OR covered_>9007199254740991 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  IF (eligible_>=0 AND covered_ BETWEEN 0 AND eligible_) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  SELECT sum(p.record_count) INTO records_ FROM observed_publication.source_pages AS p
    WHERE p.manifest_id=manifest_ HAVING count(*)=source_.page_count;
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001'; END IF;
  IF eligible_=0 AND records_<>0 THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023'; END IF;
  SELECT * INTO existing_ FROM observed_publication.source_terminals AS t WHERE t.manifest_id=manifest_;
  IF FOUND AND (eligible_,covered_)<>(existing_.eligible_count,existing_.covered_count) THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  IF existing_.manifest_id IS NULL THEN
    PERFORM observed_publication.check_source_lineage(source_,eligible_=covered_);
  END IF;
  PERFORM observed_publication.recheck_authority(source_.scope_id,principal_,'ATTEST_SOURCE',source_.domain,grant_);
  IF existing_.manifest_id IS NULL THEN
    INSERT INTO observed_publication.source_terminals VALUES (manifest_,eligible_,covered_);
  END IF;
  RETURN observed_publication.coverage_bps(eligible_,covered_);
END
$$;

CREATE TYPE observed_publication.request_partition AS (
  binding JSONB,
  generation INTEGER,
  domain TEXT,
  subject_kind TEXT,
  subject_id TEXT,
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  grant_id TEXT
);

CREATE FUNCTION observed_publication.valid_binding(binding_ JSONB) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.observed_json_keys(binding_,ARRAY['organizationId','workspaceId','storeId','connectionId','externalStoreId'])
    AND public.observed_json_id(binding_->'externalStoreId')
    AND NOT EXISTS (
      SELECT FROM jsonb_each(CASE WHEN jsonb_typeof(binding_)='object' THEN binding_ ELSE '{}'::jsonb END) AS field(key,value)
      WHERE key<>'externalStoreId' AND (jsonb_typeof(value)<>'string'
        OR (value#>>'{}') COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$')
    )
$$;

CREATE FUNCTION observed_publication.validate_principal(principal_ TEXT) RETURNS VOID
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (principal_ COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'Observed scope access denied' USING ERRCODE='42501';
  END IF;
END
$$;

CREATE FUNCTION observed_publication.decode_partition(request_ JSONB, additional_keys_ TEXT[])
RETURNS observed_publication.request_partition
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE partition_ observed_publication.request_partition; subject_ JSONB; window_ JSONB;
BEGIN
  IF pg_column_size(request_)>8192 OR octet_length(request_::text)>8192 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  IF public.observed_json_keys(request_,ARRAY['binding','generation','domain','subject','window','grantId']||additional_keys_)
    IS NOT TRUE THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023'; END IF;
  subject_:=request_->'subject';
  window_:=request_->'window';
  partition_.binding:=request_->'binding';
  partition_.domain:=request_->>'domain';
  partition_.subject_kind:=subject_->>'kind';
  partition_.subject_id:=CASE partition_.subject_kind WHEN 'SKU' THEN subject_->>'externalSkuId'
    WHEN 'CAMPAIGN' THEN subject_->>'externalCampaignId' WHEN 'CONNECTION' THEN subject_->>'connectionId'
    WHEN 'STORE' THEN '' END;
  partition_.period_start:=public.observed_json_time(window_->'periodStart');
  partition_.period_end:=public.observed_json_time(window_->'periodEnd');
  partition_.grant_id:=request_->>'grantId';
  IF (observed_publication.valid_binding(partition_.binding)
    AND public.observed_json_integer(request_->'generation',0,2147483647)
    AND public.observed_subject_valid(partition_.domain,partition_.subject_kind,partition_.subject_id)
    AND subject_=observed_publication.subject_json(partition_.subject_kind,partition_.subject_id)
    AND (partition_.subject_kind<>'CONNECTION' OR partition_.subject_id=partition_.binding->>'connectionId' COLLATE "C")
    AND public.observed_json_keys(window_,ARRAY['periodStart','periodEnd','timezone','currency'])
    AND window_->'timezone'='"Asia/Shanghai"'::jsonb AND window_->'currency'='"CNY"'::jsonb
    AND partition_.period_start<partition_.period_end AND public.observed_json_id(request_->'grantId'))
    IS NOT TRUE THEN RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023'; END IF;
  partition_.generation:=public.observed_json_number(request_->'generation')::integer;
  RETURN partition_;
END
$$;

CREATE FUNCTION observed_publication.decode_publish(
  request_ JSONB, OUT partition observed_publication.request_partition, OUT ordinal BIGINT, OUT cutoff TIMESTAMPTZ
) RETURNS RECORD
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE sequence_ NUMERIC;
BEGIN
  partition:=observed_publication.decode_partition(request_,ARRAY['expectedSequence','modelVersion','configHash','through']);
  sequence_:=public.observed_json_number(request_->'expectedSequence');
  cutoff:=public.observed_json_time(request_->'through');
  IF sequence_>9007199254740991 THEN
    RAISE EXCEPTION 'Observed source bound exceeded' USING ERRCODE='22003';
  END IF;
  IF (sequence_>=1 AND trunc(sequence_)=sequence_ AND partition.period_end<=cutoff
    AND public.observed_json_id(request_->'modelVersion') AND jsonb_typeof(request_->'configHash')='string'
    AND request_->>'configHash' COLLATE "C" ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  ordinal:=sequence_::bigint;
END
$$;

CREATE FUNCTION observed_publication.utc_ms(time_ TIMESTAMPTZ) RETURNS TEXT
LANGUAGE SQL STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT to_char(time_ AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- V1 hash tuples are UTF-8 PostgreSQL JSONB arrays of strings, integers and null, in the specified order.
-- Tuples contain no objects; only the persisted JSON result uses object serialization.
CREATE FUNCTION observed_publication.hash_tuple(fields_ JSONB) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(fields_::text,'UTF8')),'hex')
$$;

CREATE FUNCTION observed_publication.partition_hash(
  partition_ observed_publication.request_partition, source_ observed_publication.source_manifests, ordinal_ BIGINT
) RETURNS TEXT
LANGUAGE SQL STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT observed_publication.hash_tuple(jsonb_build_array('observed-publication-partition-v1',
    partition_.binding->>'organizationId',partition_.binding->>'workspaceId',partition_.binding->>'storeId',
    partition_.binding->>'connectionId',partition_.binding->>'externalStoreId',partition_.generation,
    source_.domain,source_.subject_kind,source_.subject_id,observed_publication.utc_ms(source_.period_start),
    observed_publication.utc_ms(source_.period_end),'Asia/Shanghai','CNY',observed_publication.utc_ms(source_.through),
    source_.model_version,source_.config_hash,source_.producer_version,ordinal_))
$$;

CREATE FUNCTION observed_publication.existing_ordinal(
  scope_ UUID, partition_ observed_publication.request_partition, ordinal_ BIGINT,
  cutoff_ TIMESTAMPTZ, model_ TEXT, config_ TEXT
) RETURNS BYTEA
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE latest_ BIGINT; original_ RECORD;
BEGIN
  SELECT c.certificate_bytes,m.through,m.model_version,m.config_hash INTO original_
  FROM observed_publication.certificates AS c JOIN observed_publication.source_manifests AS m USING (manifest_id)
  WHERE (c.scope_id,c.domain,c.subject_kind,c.subject_id,c.period_start,c.period_end,c.publication_sequence)
    =(scope_,partition_.domain,partition_.subject_kind,partition_.subject_id,partition_.period_start,partition_.period_end,ordinal_);
  IF FOUND THEN
    IF (original_.through,original_.model_version,original_.config_hash) IS DISTINCT FROM (cutoff_,model_,config_) THEN
      RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
    END IF;
    RETURN original_.certificate_bytes;
  END IF;
  SELECT max(c.publication_sequence) INTO latest_ FROM observed_publication.certificates AS c
  WHERE (c.scope_id,c.domain,c.subject_kind,c.subject_id,c.period_start,c.period_end)
    =(scope_,partition_.domain,partition_.subject_kind,partition_.subject_id,partition_.period_start,partition_.period_end);
  IF ordinal_<>coalesce(latest_,0)+1 THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION observed_publication.resolve_source(
  scope_ UUID, partition_ observed_publication.request_partition, cutoff_ TIMESTAMPTZ, model_ TEXT, config_ TEXT
) RETURNS observed_publication.source_manifests
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_ observed_publication.source_manifests;
BEGIN
  SELECT * INTO source_ FROM observed_publication.source_manifests AS m
  WHERE (m.scope_id,m.domain,m.subject_kind,m.subject_id,m.period_start,m.period_end,m.through)
    =(scope_,partition_.domain,partition_.subject_kind,partition_.subject_id,partition_.period_start,partition_.period_end,cutoff_);
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001'; END IF;
  IF (source_.model_version,source_.config_hash) IS DISTINCT FROM (model_,config_) THEN
    RAISE EXCEPTION 'Observed source version mismatch' USING ERRCODE='OP003';
  END IF;
  IF EXISTS (SELECT FROM observed_publication.certificates AS c WHERE c.manifest_id=source_.manifest_id) THEN
    RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002';
  END IF;
  RETURN source_;
END
$$;

CREATE FUNCTION observed_publication.check_source_page(
  source_ observed_publication.source_manifests, page_ observed_publication.source_pages,
  expected_index_ INTEGER, prior_sequence_ BIGINT
) RETURNS VOID
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE inspected_ RECORD;
BEGIN
  SELECT * INTO inspected_ FROM observed_publication.inspect_source_page(source_,page_.records_bytes);
  IF (page_.record_count,page_.first_sequence,page_.last_sequence)
        IS DISTINCT FROM (inspected_.record_count,inspected_.first_sequence,inspected_.last_sequence)
    OR page_.records_hash<>encode(sha256(page_.records_bytes),'hex')
    OR page_.page_index<>expected_index_ OR page_.page_index>=source_.page_count
    OR (page_.record_count=0 AND source_.page_count<>1)
    OR (prior_sequence_ IS NOT NULL AND prior_sequence_>=page_.first_sequence)
    OR EXISTS (
      SELECT FROM jsonb_to_recordset(inspected_.versions) AS
        actual(sequence BIGINT,fact_id TEXT,observed_at TIMESTAMPTZ,fact_hash TEXT)
      LEFT JOIN observed_publication.source_fact_ids AS f
        ON (f.manifest_id,f.fact_id)=(source_.manifest_id,actual.fact_id)
      LEFT JOIN observed_publication.source_fact_versions AS v
        ON (v.scope_id,v.domain,v.sequence)=(source_.scope_id,source_.domain,actual.sequence)
      WHERE (f.page_index,f.sequence,v.fact_id,v.fact_hash,v.observed_at)
        IS DISTINCT FROM (page_.page_index,actual.sequence,actual.fact_id,actual.fact_hash,actual.observed_at)
    )
  THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
END
$$;

CREATE FUNCTION observed_publication.page_metadata(
  partition_hash_ TEXT, page_ observed_publication.source_pages, previous_hash_ TEXT, eligible_ BIGINT, covered_ BIGINT
) RETURNS JSONB
LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('pageId','opp-'||hash_,'pageIndex',page_.page_index,'pageHash',hash_,
    'priorPageHash',previous_hash_,'expectedCursor','opc-'||previous_hash_,
    'nextCursor',CASE WHEN eligible_ IS NULL THEN 'opc-'||hash_ END,
    'terminalCoverage',CASE WHEN eligible_ IS NOT NULL THEN jsonb_build_object('coverageBasisPoints',bps_) END)
  FROM (SELECT observed_publication.coverage_bps(eligible_,covered_) AS bps_) AS coverage
  CROSS JOIN LATERAL (SELECT observed_publication.hash_tuple(jsonb_build_array('observed-publication-page-v1',
    partition_hash_,page_.page_index,previous_hash_,page_.records_hash,page_.record_count,eligible_,covered_,bps_)) AS hash_) AS digest
$$;

CREATE FUNCTION observed_publication.certify_pages(
  source_ observed_publication.source_manifests, partition_hash_ TEXT,
  OUT record_count INTEGER, OUT chain_hash TEXT, OUT pages JSONB[]
) RETURNS RECORD
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE terminal_ observed_publication.source_terminals; page_ observed_publication.source_pages;
  index_ INTEGER:=0; last_sequence_ BIGINT; final_ BOOLEAN; metadata_ JSONB;
BEGIN
  SELECT * INTO terminal_ FROM observed_publication.source_terminals AS t WHERE t.manifest_id=source_.manifest_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed source unavailable' USING ERRCODE='OP001'; END IF;
  PERFORM observed_publication.check_source_lineage(source_,terminal_.eligible_count=terminal_.covered_count);
  record_count:=0;
  pages:=ARRAY[]::jsonb[];
  FOR page_ IN SELECT * FROM observed_publication.source_pages AS p
    WHERE p.manifest_id=source_.manifest_id ORDER BY p.page_index
  LOOP
    PERFORM observed_publication.check_source_page(source_,page_,index_,last_sequence_);
    final_:=index_=source_.page_count-1;
    metadata_:=observed_publication.page_metadata(partition_hash_,page_,chain_hash,
      CASE WHEN final_ THEN terminal_.eligible_count END,CASE WHEN final_ THEN terminal_.covered_count END);
    pages:=array_append(pages,metadata_);
    chain_hash:=metadata_->>'pageHash';
    last_sequence_:=page_.last_sequence;
    record_count:=record_count+page_.record_count;
    index_:=index_+1;
  END LOOP;
  IF index_<>source_.page_count OR (terminal_.eligible_count=0 AND record_count<>0) OR record_count<>(
    SELECT count(*) FROM observed_publication.source_fact_ids AS f WHERE f.manifest_id=source_.manifest_id
  ) THEN RAISE EXCEPTION 'Observed source conflict' USING ERRCODE='OP002'; END IF;
END
$$;

CREATE FUNCTION observed_publication.store_certificate(
  source_ observed_publication.source_manifests, partition_ observed_publication.request_partition,
  ordinal_ BIGINT, partition_hash_ TEXT, record_count_ INTEGER, chain_hash_ TEXT, pages_ JSONB[],
  available_ TIMESTAMPTZ, clock_revision_ INTEGER
) RETURNS TEXT
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE recorded_ TEXT; available_text_ TEXT; hash_ TEXT; certificate_ TEXT;
BEGIN
  recorded_:=observed_publication.utc_ms(clock_timestamp());
  available_text_:=observed_publication.utc_ms(available_);
  hash_:=observed_publication.hash_tuple(jsonb_build_array('observed-publication-certificate-v1',
    partition_hash_,source_.page_count,record_count_,chain_hash_,available_text_,clock_revision_,recorded_));
  certificate_:=jsonb_build_object('binding',partition_.binding,'generation',partition_.generation,
    'domain',source_.domain,'subject',observed_publication.subject_json(source_.subject_kind,source_.subject_id),
    'window',jsonb_build_object('periodStart',observed_publication.utc_ms(source_.period_start),
      'periodEnd',observed_publication.utc_ms(source_.period_end),'timezone','Asia/Shanghai','currency','CNY'),
    'publicationId','op-'||hash_,'publicationHash',hash_,'modelVersion',source_.model_version,
    'configHash',source_.config_hash,'producerVersion',source_.producer_version,'through',observed_publication.utc_ms(source_.through),
    'clockRevision',clock_revision_,'publicationSequence',ordinal_,'pageCount',source_.page_count,'recordCount',record_count_,
    'chainHash',chain_hash_,'availableAt',available_text_,'recordedAt',recorded_)::text;
  INSERT INTO observed_publication.certificates
    (manifest_id,scope_id,domain,subject_kind,subject_id,period_start,period_end,
      publication_sequence,publication_id,publication_hash,certificate_bytes)
  VALUES (source_.manifest_id,source_.scope_id,source_.domain,source_.subject_kind,source_.subject_id,
    source_.period_start,source_.period_end,ordinal_,'op-'||hash_,hash_,convert_to(certificate_,'UTF8'));
  INSERT INTO observed_publication.certificate_pages (manifest_id,page_index,page_metadata_bytes)
    SELECT source_.manifest_id,(position_-1)::integer,convert_to(metadata_::text,'UTF8')
    FROM unnest(pages_) WITH ORDINALITY AS pages(metadata_,position_);
  RETURN certificate_;
END
$$;

CREATE FUNCTION observed_publication.publish(request_ JSONB, principal_ TEXT) RETURNS TEXT
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE decoded_ RECORD; partition_ observed_publication.request_partition; auth_ RECORD; original_ BYTEA; pin_ RECORD;
  source_ observed_publication.source_manifests; partition_hash_ TEXT; verified_ RECORD; certificate_ TEXT;
  model_ TEXT:=request_->>'modelVersion'; config_ TEXT:=request_->>'configHash';
BEGIN
  PERFORM observed_publication.validate_principal(principal_);
  SELECT * INTO decoded_ FROM observed_publication.decode_publish(request_);
  partition_:=decoded_.partition;
  SELECT * INTO auth_ FROM observed_publication.lock_authority(partition_.binding,partition_.generation,principal_,
    'PUBLISH',partition_.domain,partition_.grant_id);
  original_:=observed_publication.existing_ordinal(auth_.scope_id,partition_,decoded_.ordinal,decoded_.cutoff,model_,config_);
  IF original_ IS NOT NULL THEN
    PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,'PUBLISH',partition_.domain,partition_.grant_id);
    RETURN convert_from(original_,'UTF8');
  END IF;
  SELECT * INTO pin_ FROM observed_publication.runtime_pin(auth_.scope_id,auth_.session_id);
  IF (model_,config_) IS DISTINCT FROM ('mock-business-observed-v1'::text,pin_.config_hash) THEN
    RAISE EXCEPTION 'Observed source version mismatch' USING ERRCODE='OP003';
  END IF;
  IF decoded_.cutoff>pin_.available_at THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  source_:=observed_publication.resolve_source(auth_.scope_id,partition_,decoded_.cutoff,model_,config_);
  partition_hash_:=observed_publication.partition_hash(partition_,source_,decoded_.ordinal);
  SELECT * INTO verified_ FROM observed_publication.certify_pages(source_,partition_hash_);
  PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,'PUBLISH',partition_.domain,partition_.grant_id);
  certificate_:=observed_publication.store_certificate(source_,partition_,decoded_.ordinal,partition_hash_,
    verified_.record_count,verified_.chain_hash,verified_.pages,pin_.available_at,pin_.clock_revision);
  PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,'PUBLISH',partition_.domain,partition_.grant_id);
  RETURN certificate_;
END
$$;

CREATE FUNCTION observed_publication.read_page(request_ JSONB, principal_ TEXT) RETURNS TEXT
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE partition_ observed_publication.request_partition; capability_ TEXT; auth_ RECORD; text_ TEXT;
BEGIN
  PERFORM observed_publication.validate_principal(principal_);
  partition_:=observed_publication.decode_partition(request_,ARRAY['publicationId','publicationHash','pageIndex']);
  IF (public.observed_json_id(request_->'publicationId') AND jsonb_typeof(request_->'publicationHash')='string'
    AND request_->>'publicationHash' COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND public.observed_json_integer(request_->'pageIndex',0,4095)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid observed source input' USING ERRCODE='22023';
  END IF;
  capability_:=CASE WHEN observed_publication.login_separate('PUBLISH') THEN 'PUBLISH' ELSE 'CONSUME' END;
  SELECT * INTO auth_ FROM observed_publication.lock_authority(partition_.binding,partition_.generation,principal_,
    capability_,partition_.domain,partition_.grant_id);
  -- Strip only the outer metadata braces so nested terminal coverage and source bytes survive.
  SELECT '{"publication":'||convert_from(c.certificate_bytes,'UTF8')||','||
    left(substr(convert_from(p.page_metadata_bytes,'UTF8'),2),-1)||',"records":'||convert_from(s.records_bytes,'UTF8')||'}'
  INTO text_ FROM observed_publication.certificates AS c
  JOIN observed_publication.certificate_pages AS p USING (manifest_id)
  JOIN observed_publication.source_pages AS s USING (manifest_id,page_index)
  WHERE (c.scope_id,c.domain,c.subject_kind,c.subject_id,c.period_start,c.period_end,c.publication_id,c.publication_hash)
    =(auth_.scope_id,partition_.domain,partition_.subject_kind,partition_.subject_id,partition_.period_start,
      partition_.period_end,request_->>'publicationId',request_->>'publicationHash')
    AND p.page_index=public.observed_json_number(request_->'pageIndex')::integer;
  IF NOT FOUND THEN RAISE EXCEPTION 'Observed publication not found' USING ERRCODE='OP004'; END IF;
  PERFORM observed_publication.recheck_authority(auth_.scope_id,principal_,capability_,partition_.domain,partition_.grant_id);
  RETURN text_;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA observed_publication FROM PUBLIC,shopmate_observed_publisher,
  shopmate_observed_consumer,shopmate_observed_reader,shopmate_observed_definition_provisioner,
  shopmate_observed_source_attester;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA observed_publication TO shopmate_observed_guard;
GRANT EXECUTE ON FUNCTION
  observed_publication.stage_manifest(JSONB,INTEGER,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TIMESTAMPTZ,TIMESTAMPTZ,TEXT,TEXT,TEXT,INTEGER),
  observed_publication.stage_page(UUID,TEXT,TEXT,INTEGER,BYTEA),
  observed_publication.stage_terminal(UUID,TEXT,TEXT,BIGINT,BIGINT)
  TO shopmate_observed_source_attester;
ALTER FUNCTION
  observed_publication.stage_manifest(JSONB,INTEGER,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TIMESTAMPTZ,TIMESTAMPTZ,TEXT,TEXT,TEXT,INTEGER)
  OWNER TO shopmate_observed_guard;
ALTER FUNCTION observed_publication.stage_page(UUID,TEXT,TEXT,INTEGER,BYTEA) OWNER TO shopmate_observed_guard;
ALTER FUNCTION observed_publication.stage_terminal(UUID,TEXT,TEXT,BIGINT,BIGINT) OWNER TO shopmate_observed_guard;

REVOKE ALL ON TYPE observed_publication.request_partition FROM PUBLIC;
GRANT USAGE ON TYPE observed_publication.request_partition TO shopmate_observed_guard;
GRANT USAGE ON SCHEMA observed_publication TO shopmate_observed_publisher,shopmate_observed_consumer;
GRANT EXECUTE ON FUNCTION observed_publication.publish(JSONB,TEXT) TO shopmate_observed_publisher;
GRANT EXECUTE ON FUNCTION observed_publication.read_page(JSONB,TEXT)
  TO shopmate_observed_publisher,shopmate_observed_consumer;
ALTER FUNCTION observed_publication.publish(JSONB,TEXT) OWNER TO shopmate_observed_guard;
ALTER FUNCTION observed_publication.read_page(JSONB,TEXT) OWNER TO shopmate_observed_guard;

COMMIT;
